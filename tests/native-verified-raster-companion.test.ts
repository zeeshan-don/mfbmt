import {randomUUID,createHash} from "node:crypto";
import {resolve} from "node:path";
import sharp from "sharp";
import {expect,it,vi} from "vitest";
import {db} from "../src/lib/db";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {checkCaseRasterAuthorization} from "../src/lib/procurement/caseRasterRows";
import {caseOriginalGrantKey} from "../src/lib/procurement/caseOriginalEvidence";
import {saveAttachmentForOrganization} from "../src/lib/storage";

const sha=(x:Buffer)=>createHash("sha256").update(x).digest("hex");
const blankPixel=async(transparent=true)=>{
 const raw=await sharp({create:{width:1,height:1,channels:4,background:{r:0,g:0,b:0,alpha:transparent?0:1}}}).png().toBuffer();
 const chunks=[raw.subarray(0,8)];
 for(let i=8;i+12<=raw.length;){const n=raw.readUInt32BE(i)+12,tag=raw.toString("ascii",i+4,i+8);if(["IHDR","IDAT","IEND"].includes(tag))chunks.push(raw.subarray(i,i+n));i+=n;}
 return Buffer.concat(chunks);
};
it("binds the single current authenticated Sales request raster and only locally proven empty sibling on the normal native worker",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org="org_mfbmt",sales="sales@local.invalid",from="firstcontact@local.invalid",cover="Please quote all items in the attached image.";
 const route=await db.mailboxConnection.create({data:{organizationId:org,role:"SALES",address:sales,provider:"GMAIL",status:"CONNECTED"}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false},update:{commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false,pausedAt:null}});
 const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:50,research:false,outreach:false})!;
 await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
 const data=[["Line","Description","Qty","Unit"],["1","Copper Pipe Clamp","34","PCS"],["2","Rubber Flat Washer","72","PCS"]];
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="#fff"/><g fill="#111" font-family="Arial" font-size="20">'+data.map((r,i)=>'<text y="'+(40+60*i)+'">'+r.map((cell,k)=>'<tspan x="'+[22,98,528,605][k]+'">'+cell+'</tspan>').join("")+'</text>').join("")+'</g></svg>';
 const raster=await sharp(Buffer.from(svg)).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer(),empty=await blankPixel();
 const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,to:sales,subject:"RFQ",body:cover,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:route.id},attachments:[{filename:"demand.jpg",buffer:raster},{filename:"transparent.png",buffer:empty}]});
 const accepted=await processInboundMessage(msg.messageId);expect(accepted.outcome).toBe("neutral_case_created");
 const id=accepted.enquiryId!;
 const s=await caseRequestSource(db,org,{enquiryId:id,jobId:"",workerId:"",attempt:0});expect(s.code).toBe("CURRENT_REQUEST");const src=s.data!;
 const att=src.attachments.find(a=>a.sha256===sha(raster))!,deco=src.attachments.find(a=>a.sha256===sha(empty))!;
 expect(att).toBeTruthy();expect(deco).toBeTruthy();
 const g=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:caseOriginalGrantKey(src.sourceId)}});
 expect(JSON.parse(g.value).attachments).toHaveLength(2);
 expect(JSON.parse(g.value).attachments.every((a:{scope:string})=>a.scope==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")).toBe(true);
 const journey=["read_request","inspect_original_attachment","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","schedule_warehouse_recheck","wait_for_case_event"],called:string[]=[];
 try{
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_TURNS:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_LOCAL_TABLE_OCR_DATA:resolve("eng.traineddata")}))vi.stubEnv(k,v);
  vi.stubGlobal("fetch",async(_url:unknown,init?:RequestInit)=>{
   const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(JSON.stringify(q.input)).not.toContain(from);
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
   const next=journey[called.length],name=next==="wait_for_case_event"?next:"request_"+next;expect(next).toBeTruthy();expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
   const args:Record<string,unknown>={caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
   if(next==="inspect_original_attachment"){const selected=called.length===1?att:deco;Object.assign(args,{attachmentId:selected.id,sha256:selected.sha256});}
   if(next==="record_case_disposition"){
    const prior=q.input.findLast((v:{type:string})=>v.type==="function_call_output");
    expect(typeof prior.output).toBe("string");expect(JSON.parse(prior.output)).toMatchObject({code:"ORIGINAL_VERIFIED_DECORATION",proof:"STRUCTURALLY_EMPTY_PIXEL",attachmentId:deco.id});
    expect(prior.output).not.toContain("base64");Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
   }
   if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,sourceVersion:src.sourceVersion,rows:[{sourceLine:1,description:data[1][1],quantityText:data[1][2],unitText:data[1][3]},{sourceLine:2,description:data[2][1],quantityText:data[2][2],unitText:data[2][3]}]});
   if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
   if(next==="wait_for_case_event"){
    const d=frame.waitDependencies.find((v:{wakeOn:string})=>v.wakeOn==="WAREHOUSE_JOB_DUE");
    expect(d?.dueAt).toBeTruthy();delete args.caseEventId;delete args.caseSourceVersion;Object.assign(args,{dependencyId:d.dependencyId,wakeOn:d.wakeOn});
   }
   called.push(name);return Response.json({id:"fixture_"+called.length,model:q.model,status:"completed",usage:{input_tokens:1,output_tokens:1},output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+called.length}]});
  });
  expect(await runNextJob("offline-visual-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
  const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
  expect(called,JSON.stringify({last:mem.last,history:mem.history})).toHaveLength(journey.length);
  expect(mem.last).toBe("WAITING");
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}});
  expect(rows.map(x=>[x.description,x.quantity,x.unit])).toEqual([[data[1][1],34,"pcs"],[data[2][1],72,"pcs"]]);
  expect(rows.every(x=>x.inventoryCheckedAt&&JSON.parse(x.extractedJson!).raster?.sha256===att.sha256)).toBe(true);
  expect(await checkCaseRasterAuthorization(org,id,src,att.id)).toBe(true);
  // A changed companion stored object cannot reuse the prior exclusion receipt even
  // when the original retained metadata still names exactly the previously observed SHA.
  const old=await db.attachment.findUniqueOrThrow({where:{id:deco.id}});
  const opaque=await saveAttachmentForOrganization(await blankPixel(false),"opaque.png",org);
  await db.attachment.update({where:{id:deco.id},data:{storagePath:opaque.storagePath}});
  expect(await checkCaseRasterAuthorization(org,id,src,att.id)).toBe(false);
  await db.attachment.update({where:{id:deco.id},data:{storagePath:old.storagePath}});
  expect(await checkCaseRasterAuthorization(org,id,{...src,hasQuotedHistory:true},att.id)).toBe(false);
  expect(await checkCaseRasterAuthorization(org,id,{...src,body:"Please see the previous quotation."},att.id)).toBe(false);
  expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
},120000);