import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {approvedOfficeDemand} from "../src/lib/procurement/responsesDemandOffice";
import {processJob} from "../src/lib/workflow/process";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {readAttachment,saveAttachmentForOrganization} from "../src/lib/storage";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { syncEmailIntake } from "../src/lib/email/sync";
import { currentMessageScope } from "../src/lib/ai/currentMessageIntent";
import { parseInboundBody } from "../src/lib/email/inboundBody";
import { processInboundMessage } from "../src/lib/workflow/enquiry";

const fixture=vi.hoisted(()=>({mailboxes:vi.fn(),supplier:vi.fn(async()=>({handled:false}))}));
vi.mock("../src/lib/email/mailboxes",async(load)=>({...await load<typeof import("../src/lib/email/mailboxes")>(),
  listMailboxConnections:fixture.mailboxes,
  getMailboxAccessToken:async()=>"fixture-only",
  updateMailboxPollState:async()=>true,
}));
vi.mock("../src/lib/concurrency/mutex",async(load)=>({...await load<typeof import("../src/lib/concurrency/mutex")>(),
  withMutex:async(_key:string,fn:()=>Promise<unknown>)=>({acquired:true,value:await fn()}),
}));
vi.mock("../src/lib/workflow/supplierReply",()=>({ingestSupplierReply:fixture.supplier}));
vi.mock("../src/lib/orders/customerCounteroffer",()=>({ingestCustomerCounterofferReply:async()=>({handled:false})}));
vi.mock("../src/lib/orders/customerAcceptance",()=>({ingestCustomerAcceptanceReply:async()=>({handled:false})}));

const buyer="source-buyer@example.invalid",sales="sales@example.invalid";
const goods="M12 x 50mm hex bolt DIN 933 A2-70";
const originalPart="M8 x 25mm hex bolt DIN 933 A2-70";
const newLines=["Good morning","Please quote only the attached new schedule."];
const old="Please quote 999 PCS "+originalPart+".";
const quotedHtml="<p>"+old+"</p><p>Required by: 12 January 2025.</p>";
const topHtml="<div>"+newLines.join("<br>")+"</div>";
const csv="Description,Quantity,Unit\n"+goods+",16,PCS\n";
const csv64=Buffer.from(csv).toString("base64url");
const png64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4HIASUVORK5CYII=";
const bodyPart=(mimeType:string,content:string)=>({mimeType,body:{data:Buffer.from(content).toString("base64url")}});
const csvPart=(id:string)=>({filename:id+".csv",mimeType:"text/csv",body:{attachmentId:id}});
const oldPhoto={filename:"quoted-schedule.png",mimeType:"image/png",body:{attachmentId:"old-photo"},headers:[
  {name:"Content-Disposition",value:'inline; filename="quoted-schedule.png"'},
  {name:"Content-ID",value:"<quoted-old@example.invalid>"},
]};
const nowPhoto={filename:"actual-new.png",mimeType:"image/png",body:{data:png64},headers:[
  {name:"Content-Disposition",value:'inline; filename="actual-new.png"'},
  {name:"Content-ID",value:"<actual-new@example.invalid>"},
]};

beforeEach(async()=>{
  fixture.supplier.mockClear();
  if(!(await db.contact.findFirst({where:{email:buyer}}))) await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

let fixtureProvider:"GMAIL"|"MICROSOFT365"="GMAIL";
function mailbox(provider:"GMAIL"|"MICROSOFT365"){
  fixtureProvider=provider;
  fixture.mailboxes.mockResolvedValue([{id:"sales-fixture",organizationId:"org_mfbmt",role:"SALES",status:"CONNECTED",address:sales,provider,
    configJson:JSON.stringify({accountEmail:sales,grantedScopes:["Mail.Read","gmail.readonly"],autoSyncEnabled:true,
      ...(provider==="MICROSOFT365"?{deltaLink:"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?fixture=old"}:{})})}]);
}
async function pollAndRead(externalMessageId:string,wired=true){
  const org="org_mfbmt";
  // The adapter points to the same locally persisted provider route as the explicit
  // synthetic owner data grant. No fixture mailbox without authority elects AI.
  await db.mailboxConnection.upsert({where:{organizationId_role:{organizationId:org,role:"SALES"}},create:{id:"sales-fixture",organizationId:org,role:"SALES",status:"CONNECTED",address:sales,provider:fixtureProvider},update:{status:"CONNECTED",address:sales,provider:fixtureProvider}});
  await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false},update:{pausedAt:null,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  if(wired){const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:false})!;
   await db.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},create:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)},update:{value:JSON.stringify(policy)}});
  }else{await db.appSetting.deleteMany({where:{organizationId:org,key:"procurement.agent.v1"}});}
  const result=await syncEmailIntake({trigger:"poll"});
  expect(result,result.detail).toMatchObject({ok:true,processed:1});
  const message=await db.message.findFirstOrThrow({where:{externalMessageId}});
  const intake=await processInboundMessage(message.id);
  const stored=await db.message.findUniqueOrThrow({where:{id:message.id}});
  expect(await db.outboundMessage.count()).toBe(0);
  return {intake,message:stored};
}
async function historicalSourceCopy(messageId:string){
  // Keep the live-shaped new retained source untouched. A distinct test-only
  // pre-cutover copy exercises legacy stale-job safety against these same bytes.
  const org="org_mfbmt",m=await db.message.findUniqueOrThrow({where:{id:messageId},include:{attachments:true}}),meta=JSON.parse(m.rawMeta??"{}");
  delete meta.nativePendingCutoverV1;
  const old=await db.message.create({data:{organizationId:org,conversationId:m.conversationId,channel:"EMAIL",externalMessageId:"historical-"+randomUUID(),direction:"INBOUND",fromAddress:m.fromAddress,toAddress:m.toAddress,subject:m.subject,body:m.body,bodyRetained:m.bodyRetained,bodyHash:m.bodyHash,bodyTablesJson:m.bodyTablesJson,rawMeta:JSON.stringify(meta),processingStatus:"QUEUED",receivedAt:new Date("2025-01-01T10:00:00Z"),createdAt:new Date("2025-01-01T10:00:00Z")}});
  for(const a of m.attachments){const bytes=await readAttachment(a.storagePath),stored=await saveAttachmentForOrganization(bytes,a.filename,org);expect(stored.sha256).toBe(a.sha256);await db.attachment.create({data:{organizationId:org,messageId:old.id,filename:a.filename,mimeType:a.mimeType,detectedMime:a.detectedMime,...stored}});}
  return seedPreCutoverClassifiedEnquiryForRegression(org,old.id,"previously-classified");
}
async function assertNativeHeld(got:Awaited<ReturnType<typeof pollAndRead>>){
  expect(got.intake.outcome).toBe("agent_source_held");
  expect(got.intake.enquiryId).toBeFalsy();
  expect(got.message.processingStatus).toBe("NEEDS_REVIEW");
  expect(got.message.classification).toBeNull();
  expect(await db.attachment.count({where:{messageId:got.message.id,enquiryId:{not:null}}})).toBe(0);
  expect(await db.appSetting.count({where:{key:"procurement.original-evidence.v1:"+got.message.id}})).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
}
async function assertOnlyNewAttachment(got:Awaited<ReturnType<typeof pollAndRead>>,filename:string){
  expect(got.intake.outcome).toBe("neutral_case_created");
  expect(got.message.classification).toBeNull();
  expect(got.message.body?.replace(/\r/g,"")).toContain(newLines.join("\n"));
  expect(got.message.body).toContain(originalPart);
  expect(got.message.rawMeta).toContain('"authoredLineCount":2');expect(got.message.toAddress).toBe(sales);
  const id=got.intake.enquiryId!,org="org_mfbmt";
  expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename)).toEqual([filename]);
  const source=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0}));
  expect(source.code).toBe("CURRENT_REQUEST");expect(source.data?.body.replace(/\r/g,"").trim()).toBe(newLines.join("\n"));expect(source.data?.hasQuotedHistory).toBe(true);
  const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"neutral-case:"+got.message.id}});
  await db.backgroundJob.update({where:{id:job.id},data:{status:"PROCESSING",lockedBy:"provider-native-fixture",attempts:1,leaseExpiresAt:new Date(Date.now()+120000)}});
  const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"],called:string[]=[];
  try{
   for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
   vi.stubGlobal("fetch",async(url:unknown,init?:RequestInit)=>{
    expect(String(url)).toContain("api.openai.com/v1/responses");
    const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(JSON.stringify(q.input)).not.toContain(originalPart);expect(JSON.stringify(q.input)).not.toContain("12 January 2025");
    const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
    const next=journey[called.length],name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.map((t:{name:string})=>t.name)).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
    const att=frame.facts.originalInspections[0];
    if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:newLines[1]});
    if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,sourceVersion:frame.events[0].version,rows:[{sourceLine:1,description:goods,quantityText:"16",unitText:"PCS"}]});
    if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
    called.push(name);return Response.json({id:"fixture_"+called.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"provider_"+called.length}],usage:{input_tokens:1,output_tokens:1}});
   });
   expect((await processJob(job.id,"provider-native-fixture")).ok).toBe(true);
   const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
   expect(called,JSON.stringify(mem.history)).toHaveLength(6);
  }finally{vi.unstubAllEnvs();}
  const rows=await db.enquiryItem.findMany({where:{enquiryId:id}});expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({description:goods,quantity:16,unit:"pcs"});
  const enquiry=await db.enquiry.findUniqueOrThrow({where:{id}});
  expect(enquiry.deliveryDate).toBeNull();expect(enquiry.responseDeadline).toBeNull();
  expect(await db.outboundMessage.count()).toBe(0);
}
type GmailCase={subject?:string;html:string;plain?:string;parts?:unknown[];failedIds?:Set<string>};
function gmail(payload:GmailCase){
  mailbox("GMAIL");
  const id=randomUUID(), ext="<"+id+"@gmail-fixture.invalid>", reads:string[]=[];
  const headers=[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:payload.subject??"Fwd: older request"},{name:"Message-ID",value:ext}];
  const parts=[...(payload.plain===undefined?[]:[bodyPart("text/plain",payload.plain)]),bodyPart("text/html",payload.html),...(payload.parts??[])];
  vi.stubGlobal("fetch",vi.fn(async(input:string|URL)=>{
    const url=new URL(input);
    if(url.origin!=="https://gmail.googleapis.com")throw Error("Non-fixture network blocked");
    if(url.pathname.endsWith("/profile"))return Response.json({emailAddress:sales,historyId:"42"});
    if(url.pathname.endsWith("/messages"))return Response.json({messages:[{id}]});
    if(url.pathname.endsWith("/"+id))return Response.json({id,threadId:"thread-"+id,labelIds:["INBOX"],
      payload:{mimeType:"multipart/mixed",headers,parts}});
    if(url.pathname.includes("/attachments/")) {
      const id=url.pathname.split("/").at(-1)!;reads.push(id);
      if(payload.failedIds?.has(id))return new Response("",{status:404});
      if(id==="old-photo")return Response.json({data:png64});
      if(id==="second-image")return Response.json({data:Buffer.concat([Buffer.from(png64,"base64"),Buffer.from([0])]).toString("base64url")});
      if(id.startsWith("overflow-"))return Response.json({data:Buffer.from(csv.replace(",16,PCS",","+String(16+Number(id.slice(9)))+",PCS")).toString("base64url")});
      // Distinct provider originals, same one-row demand, preserve duplicate-digest safety.
      if(id==="new-gmail"||id==="duplicate-forward")return Response.json({data:Buffer.from(csv.replace(/\n/g,"\r\n")).toString("base64url")});
      if(id==="matched")return Response.json({data:Buffer.from(csv.replace("Description,Quantity,Unit","Item Description,Requested Quantity,UOM")).toString("base64url")});
      return Response.json({data:csv64});
    }
    throw Error("Unexpected mocked Gmail route");
  }));
  return {ext,reads};
}

describe("provider-shaped current email bodies",()=>{
  it("uses canonical Graph HTML across two authored BR lines and keeps an explicitly requested fresh file",async()=>{
    mailbox("MICROSOFT365");
    const id=randomUUID(),ext="<"+id+"@graph-fixture.invalid>";
    const html=topHtml+"<div id='divRplyFwdMsg'>"+quotedHtml+"</div>";
    vi.stubGlobal("fetch",vi.fn(async(input:string|URL)=>{
      const path=new URL(input);
      if(path.origin!=="https://graph.microsoft.com")throw Error("Non-fixture network blocked");
      if(path.pathname.endsWith("/delta"))return Response.json({value:[{id,internetMessageId:ext,conversationId:"thread-"+id,
        from:{emailAddress:{address:buyer}},toRecipients:[{emailAddress:{address:sales}}],subject:"Fwd: older request",
        body:{contentType:"HTML",content:html},hasAttachments:true}], "@odata.deltaLink":"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?fixture=next"});
      if(path.pathname.endsWith("/attachments"))return Response.json({value:[
        {"@odata.type":"#microsoft.graph.fileAttachment",name:"new-graph.csv",contentType:"text/csv",contentBytes:Buffer.from(csv).toString("base64")},
      ]});
      throw Error("Unexpected mocked Graph route");
    }));
    await assertOnlyNewAttachment(await pollAndRead(ext),"new-graph.csv");
    expect(fixture.supplier).toHaveBeenCalledWith(expect.objectContaining({body:expect.stringContaining(old),bodyHtml:null}));
  });

  it("uses HTML-only Gmail despite a quoted CID screenshot while keeping the new named schedule",async()=>{
    const g=gmail({html:topHtml+"<div class='gmail_quote'>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'></div>",
      parts:[oldPhoto,csvPart("new-gmail")]});
    await assertOnlyNewAttachment(await pollAndRead(g.ext),"new-gmail.csv");
    expect(g.reads).toEqual(["new-gmail"]);
  });

  it("does not authorize a supposedly fresh forward when its file digest is already retained on a prior source",async()=>{
    const g=gmail({html:topHtml+"<blockquote>"+quotedHtml+"</blockquote>",parts:[csvPart("duplicate-forward")]});
    const got=await pollAndRead(g.ext);expect(got.intake.outcome).toBe("neutral_case_created");
    const id=got.intake.enquiryId!,source=await db.$transaction(tx=>caseRequestSource(tx,"org_mfbmt",{enquiryId:id,jobId:"",workerId:"",attempt:0}));
    expect(source.data?.body.trim()).toBe(newLines.join("\n"));
    expect(await approvedOfficeDemand("org_mfbmt",id,source.data!,true)).toBeNull();
    expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  });
  it("keeps a current CID image, including directly supplied MIME image bytes",async()=>{
    const g=gmail({html:topHtml+"<img src='cid:actual-new@example.invalid'><img src='cid:actual-new@example.invalid'><blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'></blockquote>",
      parts:[oldPhoto,nowPhoto,csvPart("real-file")]});
    const got=await pollAndRead(g.ext);
    expect(got.intake.outcome).toBe("neutral_case_created");
    expect(g.reads).toEqual(["real-file"]);
    expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename).sort()).toEqual(["actual-new.png","real-file.csv"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
  });

  it("holds distinct Gmail MIME attachments that claim the same authored inline image",async()=>{
    const secondImage={...nowPhoto,filename:"second-claim.png",body:{attachmentId:"second-image"}};
    const g=gmail({html:topHtml+"<img src='cid:actual-new@example.invalid'>",parts:[nowPhoto,secondImage,csvPart("supplied-new")]});
    const got=await pollAndRead(g.ext);await assertNativeHeld(got);
    expect(g.reads).toEqual(["second-image","supplied-new"]);
    expect(JSON.parse(got.message.rawMeta??"{}")).toMatchObject({attachmentFetchIncomplete:true,authoredInlineAttachmentAmbiguous:true});
    const stored=await db.attachment.findMany({where:{messageId:got.message.id},select:{filename:true,sha256:true,enquiryId:true}});
    expect(stored.map(x=>x.filename).sort()).toEqual(["actual-new.png","second-claim.png","supplied-new.csv"]);
    expect(new Set(stored.map(x=>x.sha256)).size).toBe(3);
    expect(stored.every(x=>x.enquiryId===null)).toBe(true);
    // An independently created historical copy verifies the legacy stale-job
    // guard still stops before opening or choosing either ambiguous candidate.
    const old=await historicalSourceCopy(got.message.id);
    const historical=await db.enquiry.findUniqueOrThrow({where:{id:old}}),job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+old}});
    expect(await processJob(job.id,"historical-cid")).toMatchObject({parked:true});
    expect(await db.enquiry.findUniqueOrThrow({where:{id:old}})).toEqual(historical);
    const oldSource=await db.message.findFirstOrThrow({where:{enquiryId:old}});
    expect(JSON.parse(oldSource.rawMeta??"{}").authoredInlineAttachmentAmbiguous).toBe(true);
    expect(await db.documentPackage.count({where:{enquiryId:old}})).toBe(0);
    expect(await db.enquiryItem.count({where:{enquiryId:old}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("keeps an ambiguous quoted CID file instead of silently ignoring it",async()=>{
    const candidate={...oldPhoto,headers:[{name:"Content-ID",value:"<quoted-old@example.invalid>"}]};
    const g=gmail({html:topHtml+"<blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'></blockquote>",
      parts:[candidate,csvPart("retained-fresh")]});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toEqual(["old-photo","retained-fresh"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    await assertNativeHeld(got);
    expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename).sort()).toEqual(["quoted-schedule.png","retained-fresh.csv"]);
  });

  it("retains unscoped inline files and holds when the full CID scan is incomplete",async()=>{
    const g=gmail({html:topHtml+"<blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'><img src='cid:%ZZ'></blockquote>",
      parts:[oldPhoto,csvPart("retained") ]});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toEqual(["old-photo","retained"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);await assertNativeHeld(got);
  });

  it("holds when a current referenced CID is not present in the provider payload",async()=>{
    const g=gmail({html:topHtml+"<img src='cid:missing-current@example.invalid'>",parts:[csvPart("available")]});
    const got=await pollAndRead(g.ext);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    await assertNativeHeld(got);
  });

  it("preserves an actual matching text/plain alternate, with the ordinary forwarded divider intact",async()=>{
    const plain=newLines.join("\r\n")+"\r\nForwarded message:\r\n"+old;
    const g=gmail({plain,html:topHtml+"<blockquote>"+quotedHtml+"</blockquote>",parts:[csvPart("matched")]});
    const got=await pollAndRead(g.ext);
    expect(got.message.body).toBe(plain);
    await assertOnlyNewAttachment(got,"matched.csv");
  });

  it("keeps a conflicting genuine plain alternate held before any extraction",async()=>{
    const plain="Please quote a different item.\r\nForwarded message:\r\n"+old;
    const g=gmail({plain,html:topHtml+"<blockquote>"+quotedHtml+"</blockquote>",parts:[csvPart("mixed")]});
    const got=await pollAndRead(g.ext);
    expect(got.message.body).toBe(plain);
    expect(got.intake.outcome).toBe("neutral_case_created");
    const id=got.intake.enquiryId!;
    const source=await db.$transaction(tx=>caseRequestSource(tx,"org_mfbmt",{enquiryId:id,jobId:"",workerId:"",attempt:0}));
    expect(source.code).toBe("CURRENT_SCOPE_INCOMPLETE");expect(source.data).toBeNull();
    expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
  });

  it.each(["missing","overflow"] as const)("retains the valid Gmail attachment but holds an incomplete %s set",async(reason)=>{
    const ids=reason==="missing"?["partial-good","partial-missing"]:Array.from({length:11},(_,i)=>"overflow-"+i);
    const g=gmail({html:topHtml,parts:ids.map(csvPart),failedIds:new Set(["partial-missing"])});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toHaveLength(reason==="missing"?2:10);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    await assertNativeHeld(got);
    expect(await db.attachment.count({where:{messageId:got.message.id}})).toBeGreaterThan(0);
  });

  it("retains a fresh provider message with absent tenant permission without a legacy enquiry",async()=>{
    const g=gmail({html:topHtml,parts:[csvPart("unprovisioned")]});
    const got=await pollAndRead(g.ext,false);
    expect(got.intake.outcome).toBe("agent_policy_held");expect(got.intake.enquiryId).toBeFalsy();
    expect(got.message.processingStatus).toBe("NEEDS_REVIEW");expect(got.message.classification).toBeNull();
    expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename)).toEqual(["unprovisioned.csv"]);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it.each(["Original Message","Forwarded message:","----- Original Message -----","Begin forwarded message:"])(
    "recognizes the same standalone divider in both plaintext parsers: %s",async(marker)=>{
      const fresh=newLines.join("\n"), text=fresh+"\n"+marker+"\n"+old;
      expect(currentMessageScope(text,null,"EMAIL")).toMatchObject({body:fresh,hasHistory:true,authoredLineCount:2});
      expect((await parseInboundBody({plain:text,authoredReplyOnly:true})).text).toBe(fresh);
      const prose="Please quote the forwarded message reference number separately.";
      expect(currentMessageScope(prose,null,"EMAIL").hasHistory).toBe(false);
    });
});
