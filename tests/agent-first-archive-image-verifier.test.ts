import {createHash,randomUUID} from "node:crypto";
import {existsSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import path from "node:path";
import {it,expect,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {JOB_TYPES} from "../src/lib/constants";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {caseOriginalGrantKey} from "../src/lib/procurement/caseOriginalEvidence";
import {checkCaseRasterAuthorization,proveCaseRasterRows} from "../src/lib/procurement/caseRasterRows";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const sh=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const obj=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
const arr=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
const parse=(v:unknown)=>{try{return obj(JSON.parse(String(v)));}catch{return {};}};
const json=(f:string)=>JSON.parse(readFileSync(f,"utf8").replace(/^\uFEFF/,""));
type Row={requestedLiteral:string;quantity:number|null;unit:string;quantityScorable:boolean;evidenceRefs:Record<string,unknown>[]};
type Gold={ref:string;originalTextSha256:string;isCurrentProductDemand:boolean;role:string;attachments:{relativePath:string;sha256:string;role:string}[];rows:Row[]};
type RecordRow={ref:string;originalText:string;attachmentRefs:string[]};
type FileRow={url:string;relativePath:string;sha256:string;bytes:number;originalName:string};
type Source=NonNullable<Awaited<ReturnType<typeof caseRequestSource>>["data"]>;
const material=new Set(["demand_specification","demand_table","historical_commercial_document"]);
const goldSHA="4111b71969b6e99f64df5b5333d1b3b87dfca1285dd7d98d12ecb89ce21369a7";
const dummy="verifier-fixture-only-no-network";
// SEPARATE FROM BLIND REPLAY. Source-adjudicated rows and decoration roles intentionally serve
// only as explicit verifier test stimuli, never model predictions, grants from mail, or release evidence.
it.skipIf(process.env.ARGUS_ARCHIVE_IMAGE_VERIFIER_OFFLINE!=="1")("challenges the native raster verifier with frozen private proposals, plus wrong-source, wrong-quantity and non-demand controls",async()=>{
  const cwd=realpathSync(process.cwd()),safe=realpathSync(path.join(cwd,"tmp-verify","argus-responses-d-43ac45a")),dir=realpathSync(process.env.ARGUS_INTEGRATION_RECEIPT_DIR??"");
  const boot=(process.env.NODE_OPTIONS??"").replace(/\\/g,"/").toLowerCase(),loaded=(f:string)=>boot.includes(f.replace(/\\/g,"/").toLowerCase());
  const pg=new URL(process.env.DATABASE_URL??"");
  if(!loaded(path.join(cwd,"integration-net-fence.cjs"))||!loaded(path.join(safe,"private-env.cjs"))||pg.hostname!=="127.0.0.1"||!/^\/argus_vt_[a-f0-9]{12}_test_[a-f0-9]{16}$/.test(pg.pathname)||
    process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||path.dirname(dir)!==safe||!path.basename(dir).startsWith(".overnight-")||!existsSync(path.join(dir,"started.json")))throw Error("Require fresh fenced no-network/no-dotenv isolated DB fixture");
  const root=realpathSync(path.join(cwd,"Argus Training")),originals=realpathSync(path.join(root,"original-attachments")),goldFile=path.join(root,"independent-reference-v1.json");
  expect(sh(readFileSync(goldFile))).toBe(goldSHA);
  const gold=json(goldFile).cases as Gold[],index=json(path.join(root,"hamza-visible-enquiries.json")).records as RecordRow[],manifest=json(path.join(root,"hamza-attachment-manifest.json")).attachments as FileRow[];
  const positives=gold.filter(g=>g.isCurrentProductDemand&&g.attachments.some(a=>material.has(a.role))),quote=gold.find(g=>g.role==="commercial_quote"&&g.attachments.some(a=>a.role==="historical_commercial_document"));
  expect(positives).toHaveLength(3);if(!quote)throw Error("Missing independent quote negative");
  const cases=[...positives,quote].map((g,i)=>{const r=index.find(m=>m.ref===g.ref);if(!r||sh(r.originalText)!==g.originalTextSha256)throw Error("Body integrity mismatch");
    const files=r.attachmentRefs.map(url=>{const m=manifest.find(a=>a.url===url);if(!m)throw Error("Manifest gap");
      const evidence=g.attachments.find(a=>a.sha256===m.sha256&&a.relativePath.replace(/\\/g,"/")===m.relativePath.replace(/\\/g,"/"));if(!evidence)throw Error("Gold attachment binding missing");
      const p=realpathSync(path.join(root,m.relativePath));if(!p.startsWith(originals+path.sep))throw Error("Outside original archive");
      const raw=readFileSync(p);if(raw.length!==m.bytes||sh(raw)!==m.sha256)throw Error("Attachment integrity mismatch");
      return {sha:m.sha256,name:m.originalName,raw,role:evidence.role,mime:raw[0]===137?"image/png":"image/jpeg"};});
    return {g,id:"qa-controlled-source-"+i,b:r.originalText,files};});
  const staged=new Map<string,{ordinal:number,active:string,types:Map<string,string>}>(),attempted=new Map<string,Set<string>>(),presented=new Set<string>(),proposed=new Set<string>(),dispositionIssued=new Set<string>();
  const idToCase=new Map<number,{sourceId:string,enquiry:string}>();const events:Record<string,unknown>[]=[];let visible=0,counts=0,unexpected=0;
  const now=Date.now(),sales="sales@qa-verifier.invalid",proc="proc@qa-verifier.invalid",buyer="customer@qa-verifier.invalid";
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:dummy,ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"0.1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"0.2",ARGUS_CASE_GOVERNOR_KEY:"",AI_PROVIDER:"none",OCR_PROVIDER:"none",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
  const proposal=(g:Gold,id:string,version:string)=>({sourceId:id,sourceVersion:version,rows:g.rows.map((r,i)=>({sourceLine:i+1,description:r.requestedLiteral,quantityText:r.quantityScorable&&r.quantity!==null?String(r.quantity):"",unitText:r.unit}))});
  const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(x,init)=>{
    const u=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url),method=init?.method??"GET",auth=new Headers(init?.headers).get("authorization");
    if(u.href==="https://api.openai.com/v1/responses"&&method==="POST"&&auth==="Bearer "+dummy){
      const w=parse(init?.body),input=arr(w.input).map(obj),menu=arr(w.tools).map(t=>obj(t).name),ctx=parse(input.filter(x=>x.role==="user").at(-1)?.content),active=arr(ctx.events).map(obj).find(e=>e.lane==="request");
      if(w.model!=="gpt-6.2-sol"||w.store!==false||!menu.includes("wait_for_case_event"))throw Error("Unexpected test wire request");let name="wait_for_case_event";let args:Record<string,unknown>={};
      if(typeof active?.id==="string"&&typeof active.version==="string"){
        const st=staged.get(active.id);if(!st)throw Error("No independently staged native source");const c=cases[st.ordinal],history=arr(obj(ctx.facts).recent).map(obj),seen=attempted.get(active.id)??new Set<string>();attempted.set(active.id,seen);
        const obs=input.filter(x=>x.type==="function_call_output").map(x=>{const parts=arr(x.output).map(obj),res=parse(parts.length?parts.find(z=>z.type==="input_text")?.text:x.output);
          if(res.ok===true&&res.authority==="UNTRUSTED_EVIDENCE_ONLY"&&res.sourceId===active.id&&parts.some(t=>t.type==="input_image"&&typeof t.image_url==="string"&&t.image_url.startsWith("data:image/"))&&typeof res.attachmentId==="string")presented.add(res.attachmentId);
          return res;});
        const original=obs.find(a=>a.code==="CURRENT_REQUEST"),d=obj(original?.data);
        const next=arr(d.attachments).map(obj).filter(a=>typeof a.id==="string"&&!seen.has(a.id)).sort((a,b)=>Number(b.id===st.active)-Number(a.id===st.active))[0];
        if(!original&&menu.includes("request_read_request"))name="request_read_request";
        else if(menu.includes("request_inspect_original_attachment")&&typeof next?.id==="string"&&typeof next.sha256==="string"){name="request_inspect_original_attachment";args={attachmentId:next.id,sha256:next.sha256};seen.add(next.id);}
        else if(menu.includes("request_record_case_disposition")&&!dispositionIssued.has(active.id)&&typeof d.body==="string"){
          const q=d.body.split(/\r?\n/).map(a=>a.trim()).find(Boolean)?.slice(0,350);if(q){name="request_record_case_disposition";args={disposition:c.g.isCurrentProductDemand?"DEMAND":"NON_DEMAND",sourceQuote:q};dispositionIssued.add(active.id);}
        }else if(menu.includes("request_save_extracted_demand")&&c.g.isCurrentProductDemand&&c.g.rows.every(r=>r.quantityScorable)&&!proposed.has(active.id)&&!history.some(r=>r.action==="save_extracted_demand")){
          name="request_save_extracted_demand";args=proposal(c.g,st.active,active.version);proposed.add(active.id);
        }
        if(name!=="wait_for_case_event")Object.assign(args,{caseEventId:active.id,caseSourceVersion:active.version});
      }
      const id="gold_control_"+(++counts);return Response.json({id:"offline_"+id,model:w.model,status:"completed",usage:{input_tokens:12,output_tokens:4},output:[{type:"function_call",id:"fc_"+id,call_id:id,name,arguments:JSON.stringify(args)}]});
    }
    const addr=auth==="Bearer verifier-sales"?sales:auth==="Bearer verifier-proc"?proc:null;
    if(u.origin!=="https://gmail.googleapis.com"||method!=="GET"||!addr||!u.pathname.startsWith("/gmail/v1/users/me/")){unexpected++;throw Error("External access disabled");}
    const route=u.pathname.slice("/gmail/v1/users/me/".length),avail=addr===sales?cases.slice(0,visible):[];
    if(route==="profile")return Response.json({emailAddress:addr,historyId:String(6000+visible)});
    if(route==="messages")return Response.json({messages:avail.map(c=>({id:c.id}))});
    if(route==="history"){const old=Number(u.searchParams.get("startHistoryId")??"6000");return Response.json({historyId:String(6000+visible),history:avail.map((c,i)=>({id:String(6001+i),messagesAdded:[{message:{id:c.id,labelIds:["INBOX"]}}]})).filter(h=>Number(h.id)>old)});}
    const [,id,kind,k]=route.split("/"),c=avail.find(x=>x.id===id);if(!c)throw Error("Unknown local fixture");
    if(kind==="attachments"){const f=c.files[Number(k)];return Response.json({size:f.raw.length,data:f.raw.toString("base64url")});}
    return Response.json({id,threadId:"thread-"+id,internalDate:String(now-30000+visible),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[
      {name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Controlled verifier packet"},{name:"Message-ID",value:"<"+id+"@qa-verifier.invalid>"}],
      parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(c.b),data:Buffer.from(c.b).toString("base64url")}},...c.files.map((f,i)=>({mimeType:f.mime,filename:f.name,body:{size:f.raw.length,attachmentId:String(i)}}))]}});
  });
  resetRecordedTransportMessages();
  try{
    const org=(await rawDb.organization.create({data:{slug:"private-verifier-"+randomUUID(),name:"Disposable verifier fixture"}})).id;
    await runWithTenant({organizationId:org,source:"test"},async()=>{
      await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
      await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,pausedAt:null,commercialWorkflow:"OWNER_APPROVAL"}});
      await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",mailbox:sales,allowSalesText:true,allowSalesImages:true,allowSalesDocuments:true,allowNonbindingRfq:false,allowCommercialData:false,allowPublicResearch:false,agentFirst:{enabled:true,maxCalls:48,maxUsd:100}})}});
      for(const [role,address,token] of [["SALES",sales,"verifier-sales"],["PROCUREMENT",proc,"verifier-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"local-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
      for(const [ord,c] of cases.entries()){
        visible=ord+1;expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);await runNextJob("qa-file-verifier",{organizationId:org,types:["INGEST_MESSAGE"]});
        const message=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:"<"+c.id+"@qa-verifier.invalid>"},select:{id:true,enquiryId:true,bodyHash:true}});
        if(!message.enquiryId||message.bodyHash!==c.g.originalTextSha256)throw Error("No current native case/body");
        const enq=message.enquiryId,src=await caseRequestSource(db,org,{enquiryId:enq,jobId:"",workerId:"",attempt:0}),d=src.data;
        if(!d||d.sourceId!==message.id||d.attachments.length!==c.files.length)throw Error("No pinned source/manifest");
        const types=new Map<string,string>();const grants=d.attachments.map(a=>{const labels=c.files.filter(f=>f.sha===a.sha256);if(labels.length!==1)throw Error("Ambiguous file labels, no grant");const role=labels[0].role;types.set(a.id,role);
          if(role!=="decorative_branding_or_signature"&&!material.has(role))throw Error("Unclassified file not granted");return {id:a.id,sha256:a.sha256,scope:role==="decorative_branding_or_signature"?"EXCLUDE_VERIFIED_DECORATION":"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"};});
        const focus=d.attachments.find(a=>material.has(types.get(a.id)??""));if(!focus)throw Error("Missing staged challenge original");
        await db.appSetting.create({data:{key:caseOriginalGrantKey(d.sourceId),value:JSON.stringify({processor:"OPENAI_RESPONSES",sourceVersion:src.version,attachments:grants})}});
        staged.set(message.id,{ordinal:ord,active:focus.id,types});idToCase.set(ord,{sourceId:message.id,enquiry:enq});
        for(let turn=0;turn<15;turn++){
          const q=await db.backgroundJob.findFirst({where:{organizationId:org,status:"QUEUED",type:{in:["EXTRACT_ENQUIRY","PROCUREMENT_CASE_RESUME"]},runAfter:{lte:new Date(Date.now()+2000)}},orderBy:{runAfter:"asc"},select:{runAfter:true,type:true}});
          if(!q)break;const t=Object.values(JOB_TYPES).find(e=>e===q.type);if(!t)break;
          await new Promise(r=>setTimeout(r,Math.max(0,q.runAfter.getTime()-Date.now()+10)));const used=await runNextJob("qa-file-verifier",{organizationId:org,types:[t]});if(!used.ran)break;
        }
      }
      for(const [ord,c] of cases.entries()){
        const ref=idToCase.get(ord)!,st=staged.get(ref.sourceId)!,current=await caseRequestSource(db,org,{enquiryId:ref.enquiry,jobId:"",workerId:"",attempt:0});
        const d=current.data,prior=await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+ref.enquiry}});
        const memory=parse(prior.value),h=arr(memory.history).map(obj),triage=parse((await db.appSetting.findFirst({where:{key:"procurement.case.triage.v1:"+ref.enquiry}}))?.value).state;
        const materialRole=st.types.get(st.active),deco=[...st.types].find(([,t])=>t==="decorative_branding_or_signature")?.[0],foreign=[...staged.values()].find(v=>v.ordinal!==ord)!.active;
        const check=async(src:Source,selected:string,params:unknown)=>!!await proveCaseRasterRows(org,ref.enquiry,src,selected,params);
        const positiveEligible=c.g.isCurrentProductDemand&&c.g.rows.every(r=>r.quantityScorable&&r.quantity!==null);
        const base=proposal(c.g.isCurrentProductDemand?c.g:positives.find(g=>g.rows.every(r=>r.quantityScorable))!,st.active,current.version);
        if(!base.rows.length)throw Error("Missing control packet");const changed=structuredClone(base);
        changed.rows[0].quantityText=String(Number(changed.rows[0].quantityText||0)+1);
        const swapped=structuredClone(base);if(swapped.rows.length>1){const second=swapped.rows.find(r=>r.quantityText!==swapped.rows[0].quantityText);if(second)[swapped.rows[0].quantityText,second.quantityText]=[second.quantityText,swapped.rows[0].quantityText];}
        const wrongQty=d?await check(d,st.active,changed):false,wrongFile=d?await check(d,foreign,{...base,sourceId:foreign}):false;
        const decoration=d&&deco?await check(d,deco,{...base,sourceId:deco}):false;
        const different=JSON.stringify(swapped.rows)!==JSON.stringify(base.rows),swappedPassed=d&&different?await check(d,st.active,swapped):false;
        const authorized=d?await checkCaseRasterAuthorization(org,ref.enquiry,d,st.active):false;
        const valid=d&&positiveEligible?await check(d,st.active,base):false,quoteAccepted=d&&!c.g.isCurrentProductDemand?await check(d,st.active,base):false;
        const lines=await db.enquiryItem.findMany({where:{enquiryId:ref.enquiry,organizationId:org,retiredAt:null},select:{extractedJson:true}});
        const actionResults=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:ref.enquiry,type:"PROC_CASE_TOOL_RESULT"},select:{payloadJson:true}});
        const evidenceRows=lines.filter(l=>obj(parse(l.extractedJson).raster).attachmentId===st.active).length;
        events.push({role:materialRole,sourceBodySha:c.g.originalTextSha256,focusSha:c.files.find(f=>f.role===materialRole)?.sha??null,expectedImageRows:c.g.isCurrentProductDemand?c.g.rows.length:0,
          explicitQuantityRows:c.g.rows.filter(r=>r.quantityScorable).length,quantityEvidence:c.g.rows.some(r=>r.evidenceRefs.some(a=>a.kind==="quantity"))?"body-plus-image":positiveEligible?"image-declared":"absent-or-negative",
          stagedDecorativeGrants:[...st.types.values()].filter(l=>l==="decorative_branding_or_signature").length,nativeTriage:triage??null,nativeCheckpoint:memory.last??null,
          verifiedDecorationReceipts:h.filter(x=>x.code==="ORIGINAL_VERIFIED_DECORATION"&&x.ok).length,focusNativeInspection:h.some(x=>x.ok&&x.code==="ORIGINAL_RASTER_EVIDENCE"&&arr(x.refs).includes(st.active)),actualPixelAtFixtureBoundary:presented.has(st.active),
          currentNativeSource:!!d,sourceWasMarkedHistorical:d?.hasQuotedHistory??null,duplicateNativeHashes:d?d.attachments.length-new Set(d.attachments.map(a=>a.sha256)).size:null,
          nativeSourceAuthorization:authorized,positiveProposedToWorker:proposed.has(ref.sourceId),positiveEligible,positiveProof:valid,
          stage:!d?"NO_NATIVE_SOURCE":!positiveEligible?"ABSENT_QUANTITY_OR_NEGATIVE":!authorized?"NATIVE_SCOPE_DECLINED_BEFORE_OCR":valid?"PROVEN_BY_NATIVE_RASTER_VERIFIER":"OCR_OR_ROW_BINDING_NOT_PROVEN",
          acceptedRowsFromFocus:evidenceRows,workerSaveCodes:actionResults.map(r=>parse(r.payloadJson)).filter(o=>o.tool==="request_save_extracted_demand").map(o=>o.code),
          wrongQuantityPassed:wrongQty,crossFilePassed:wrongFile,decorationPassed:decoration,swappedDistinctQtyControl:different,swappedDistinctQtyPassed:swappedPassed,quotePassed:quoteAccepted});
      }
      const out={schema:1,candidate:process.env.ARGUS_INTEGRATION_SHA,focusGold:goldSHA,mode:"Gold proposals and human-labelled decoration permissions in dedicated local verifier only. Not extraction, not a blind replay and not product adoption.",actualProviderCalls:0,simulatedTurns:counts,externalRequests:unexpected,recordedOutbound:getRecordedTransportMessages().length,events};
      writeFileSync(path.join(dir,"private-native-image-verifier.json"),JSON.stringify(out,null,2));
      expect(events).toHaveLength(4);expect(unexpected).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
      // Default diagnostics only confirm negatives; release acceptance explicitly requires actual positive writes.
      // Do not pass a release on an empty/no-op verifier.
      if(process.env.ARGUS_ARCHIVE_REQUIRE_EXACT_RASTER==="1"){
        const required=events.filter(e=>e.positiveEligible);expect(required).toHaveLength(2);
        for(const e of required){expect(e.actualPixelAtFixtureBoundary).toBe(true);expect(e.positiveProof).toBe(true);expect(e.acceptedRowsFromFocus).toBe(e.expectedImageRows);}
        for(const e of events.filter(x=>!x.positiveEligible))expect(e.acceptedRowsFromFocus).toBe(0);
      }
      for(const e of events){expect(e.wrongQuantityPassed).toBe(false);expect(e.crossFilePassed).toBe(false);expect(e.decorationPassed).toBe(false);expect(e.quotePassed).toBe(false);expect(e.swappedDistinctQtyPassed).toBe(false);}
    });
  }finally{mock.mockRestore();vi.unstubAllEnvs();await rawDb.$disconnect();}
},600000);

