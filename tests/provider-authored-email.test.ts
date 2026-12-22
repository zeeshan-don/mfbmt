import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { syncEmailIntake } from "../src/lib/email/sync";
import { currentMessageScope } from "../src/lib/ai/currentMessageIntent";
import { parseInboundBody } from "../src/lib/email/inboundBody";
import { extractEnquiryById,processInboundMessage } from "../src/lib/workflow/enquiry";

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
afterEach(()=>vi.unstubAllGlobals());

function mailbox(provider:"GMAIL"|"MICROSOFT365"){
  fixture.mailboxes.mockResolvedValue([{id:"sales-fixture",organizationId:"org_mfbmt",role:"SALES",status:"CONNECTED",address:sales,provider,
    configJson:JSON.stringify({accountEmail:sales,grantedScopes:["Mail.Read","gmail.readonly"],autoSyncEnabled:true,
      ...(provider==="MICROSOFT365"?{deltaLink:"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?fixture=old"}:{})})}]);
}
async function pollAndRead(externalMessageId:string){
  const result=await syncEmailIntake({trigger:"poll"});
  expect(result,result.detail).toMatchObject({ok:true,processed:1});
  const message=await db.message.findFirstOrThrow({where:{externalMessageId}});
  const intake=await processInboundMessage(message.id);
  const stored=await db.message.findUniqueOrThrow({where:{id:message.id}});
  expect(await db.outboundMessage.count()).toBe(0);
  return {intake,message:stored};
}
async function assertOnlyNewAttachment(got:Awaited<ReturnType<typeof pollAndRead>>,filename:string){
  expect(got.intake.outcome).toBe("enquiry_created");
  expect(got.message.classification).toBe("RFQ");
  expect(got.message.body).toContain(newLines.join("\n"));
  expect(got.message.body).toContain(originalPart);
  expect(got.message.rawMeta).toContain('"authoredLineCount":2');
  const id=got.intake.enquiryId!;
  expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename)).toEqual([filename]);
  expect((await extractEnquiryById(id,{skipAutoSourcing:true})).items).toBe(1);
  const row=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
  expect(row).toMatchObject({description:goods,quantity:16,unit:"pcs"});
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

  it("keeps a current CID image, including directly supplied MIME image bytes",async()=>{
    const g=gmail({html:topHtml+"<img src='cid:actual-new@example.invalid'><img src='cid:actual-new@example.invalid'><blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'></blockquote>",
      parts:[oldPhoto,nowPhoto,csvPart("real-file")]});
    const got=await pollAndRead(g.ext);
    expect(got.intake.outcome).toBe("enquiry_created");
    expect(g.reads).toEqual(["real-file"]);
    expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename).sort()).toEqual(["actual-new.png","real-file.csv"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
  });

  it("holds distinct Gmail MIME attachments that claim the same authored inline image",async()=>{
    // Different bytes under one CID are two candidates, not one proven original.
    const secondImage={...nowPhoto,filename:"second-claim.png",body:{attachmentId:"second-image"}};
    const g=gmail({html:topHtml+"<img src='cid:actual-new@example.invalid'>",parts:[nowPhoto,secondImage,csvPart("supplied-new")]});
    const got=await pollAndRead(g.ext);
    const id=got.intake.enquiryId!;
    expect(got.intake.outcome).toBe("needs_review");
    expect(g.reads).toEqual(["second-image","supplied-new"]);
    expect(JSON.parse(got.message.rawMeta??"{}")).toMatchObject({attachmentFetchIncomplete:true,authoredInlineAttachmentAmbiguous:true});
    const stored=await db.attachment.findMany({where:{messageId:got.message.id},select:{filename:true,sha256:true,enquiryId:true}});
    expect(stored.map(x=>x.filename).sort()).toEqual(["actual-new.png","second-claim.png","supplied-new.csv"]);
    expect(new Set(stored.map(x=>x.sha256)).size).toBe(3);
    expect(stored.every(x=>x.enquiryId===id)).toBe(true);
    const enq=await db.enquiry.findUniqueOrThrow({where:{id}});
    expect(enq).toMatchObject({status:"NEEDS_REVIEW",requiresReview:true,reviewReason:expect.stringMatching(/more than one attachment claims the same image/i)});
    expect(got.message.processingStatus).toBe("NEEDS_REVIEW");
    // A manual/stale extraction job must also stop before opening any candidate.
    expect(await extractEnquiryById(id,{forceDocumentProcessing:true})).toEqual({items:0,requiresReview:true});
    expect(await db.documentPackage.count({where:{enquiryId:id}})).toBe(0);
    expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(0);
    expect(await db.backgroundJob.count({where:{type:{in:["EXTRACT_ENQUIRY","SOURCING_ENQUIRY"]},payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("keeps an ambiguous quoted CID file instead of silently ignoring it",async()=>{
    const candidate={...oldPhoto,headers:[{name:"Content-ID",value:"<quoted-old@example.invalid>"}]};
    const g=gmail({html:topHtml+"<blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'></blockquote>",
      parts:[candidate,csvPart("retained-fresh")]});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toEqual(["old-photo","retained-fresh"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    expect((await db.attachment.findMany({where:{messageId:got.message.id}})).map(x=>x.filename).sort()).toEqual(["quoted-schedule.png","retained-fresh.csv"]);
  });

  it("retains unscoped inline files and holds when the full CID scan is incomplete",async()=>{
    const g=gmail({html:topHtml+"<blockquote>"+quotedHtml+"<img src='cid:quoted-old@example.invalid'><img src='cid:%ZZ'></blockquote>",
      parts:[oldPhoto,csvPart("retained") ]});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toEqual(["old-photo","retained"]);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
  });

  it("holds when a current referenced CID is not present in the provider payload",async()=>{
    const g=gmail({html:topHtml+"<img src='cid:missing-current@example.invalid'>",parts:[csvPart("available")]});
    const got=await pollAndRead(g.ext);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    expect(got.intake.enquiryId).toBeTruthy();
    const enq=await db.enquiry.findUniqueOrThrow({where:{id:got.intake.enquiryId!}});
    expect(enq.reviewReason).toMatch(/complete attachment set/i);
  });

  it("preserves an actual matching text/plain alternate, with the ordinary forwarded divider intact",async()=>{
    const plain=newLines.join("\r\n")+"\r\nForwarded message:\r\n"+old;
    const g=gmail({plain,html:topHtml+"<blockquote>"+quotedHtml+"</blockquote>",parts:[csvPart("matched")]});
    const got=await pollAndRead(g.ext);
    expect(got.message.body).toBe(plain);
    expect(got.intake.outcome).toBe("enquiry_created");
    expect((await extractEnquiryById(got.intake.enquiryId!,{skipAutoSourcing:true})).items).toBe(1);
  });

  it("keeps a conflicting genuine plain alternate held before any extraction",async()=>{
    const plain="Please quote a different item.\r\nForwarded message:\r\n"+old;
    const g=gmail({plain,html:topHtml+"<blockquote>"+quotedHtml+"</blockquote>",parts:[csvPart("mixed")]});
    const got=await pollAndRead(g.ext);
    expect(got.message.body).toBe(plain);
    expect(got.intake.outcome).toBe("needs_review");
    const id=got.intake.enquiryId!;
    expect((await db.enquiry.findUniqueOrThrow({where:{id}})).reviewReason).toMatch(/formatted versions disagree/i);
    expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
  });

  it.each(["missing","overflow"] as const)("retains the valid Gmail attachment but holds an incomplete %s set",async(reason)=>{
    const ids=reason==="missing"?["partial-good","partial-missing"]:Array.from({length:11},(_,i)=>"overflow-"+i);
    const g=gmail({html:topHtml,parts:ids.map(csvPart),failedIds:new Set(["partial-missing"])});
    const got=await pollAndRead(g.ext);
    expect(g.reads).toHaveLength(reason==="missing"?2:10);
    expect(JSON.parse(got.message.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    expect(got.intake.enquiryId).toBeTruthy();
    const id=got.intake.enquiryId!;
    const enq=await db.enquiry.findUniqueOrThrow({where:{id}});
    expect(enq.requiresReview).toBe(true);
    expect(enq.reviewReason).toMatch(/complete attachment set/i);
    expect(await db.attachment.count({where:{messageId:got.message.id}})).toBeGreaterThan(0);
    expect(await db.backgroundJob.count({where:{type:{in:["EXTRACT_ENQUIRY","SOURCING_ENQUIRY"]},payloadJson:{contains:id}}})).toBe(0);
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
