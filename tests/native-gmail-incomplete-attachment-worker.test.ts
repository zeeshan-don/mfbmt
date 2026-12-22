import { expect,it,vi } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { db } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import { getOwnerWorkQueue } from "../src/lib/workflow/ownerWorkQueue";
import { hasPassiveImageIntake } from "../src/lib/workflow/passiveImageIntake";
import { readAttachmentIntegrityDiagnostic } from "../src/lib/workflow/attachmentIntegrityDiagnostic";
import { enquiryReviewPresentation } from "../src/lib/enquiries/workspace";

it("holds a native Gmail partial attachment transfer without a stuck reading state, retry or duplicate suppliers",async()=>{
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
  const unexpected:string[]=[];
  const mailId=(id:string)=>"<"+id+"@transport-fixture.invalid>";
  const guard=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
    const token=new Headers(init?.headers).get("Authorization");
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
    async function poll(index:number,trigger:"poll"|"manual"="poll"){
      visible=index+1;
      expect(await syncEmailIntake({trigger})).toMatchObject({ok:true,processed:1,failed:0});
      expect(await runNextJob("native-intake",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
      return db.message.findFirstOrThrow({where:{externalMessageId:mailId(examples[index].id)}});
    }
    const incomplete=await poll(0);
    const incompleteEnquiry=await db.enquiry.findUniqueOrThrow({where:{id:incomplete.enquiryId!},include:{items:true,attachments:true}});
    expect(seen).toEqual([{route:"retained",status:200},{route:"server-unavailable",status:503},{route:"server-unavailable",status:503}]);
    expect(incomplete).toMatchObject({classification:"RFQ",processingStatus:"NEEDS_REVIEW",body:examples[0].body});
    expect(JSON.parse(incomplete.rawMeta??"{}")).toMatchObject({attachmentFetchIncomplete:true});
    expect(incompleteEnquiry).toMatchObject({status:"NEEDS_REVIEW",requiresReview:true,reviewReason:expect.stringContaining("did not supply the complete attachment set"),items:[]});
    expect(incompleteEnquiry.attachments).toHaveLength(1);
    expect(incompleteEnquiry.attachments[0]).toMatchObject({messageId:incomplete.id,sha256:createHash("sha256").update(safe).digest("hex"),sizeBytes:safe.length});
    expect(hasPassiveImageIntake(incompleteEnquiry,0)).toBe(false);
    expect(readAttachmentIntegrityDiagnostic(incompleteEnquiry)).toBeNull();
    expect((await getOwnerWorkQueue()).items.some(item=>item.kind==="ENQUIRY_REVIEW"&&item.dealKey.includes(incompleteEnquiry.id))).toBe(true);
    expect(enquiryReviewPresentation({status:"NEEDS_REVIEW",classification:"RFQ",requiresReview:true,reason:incompleteEnquiry.reviewReason,hasIncompleteSource:true,lines:[]})?.kind).toBe("source");
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY","SOURCING_ENQUIRY"]})).toMatchObject({ran:false});
    expect(await db.backgroundJob.count({where:{type:{not:"INGEST_MESSAGE"}}})).toBe(0);
    const totals=async()=>[await db.message.count(),await db.enquiry.count(),await db.attachment.count(),await db.enquiryItem.count(),await db.backgroundJob.count()];
    const before=await totals();
    replayRecent=true;
    try { expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0}); }
    finally { replayRecent=false; }
    expect(await totals()).toEqual(before);
    expect(await db.message.findUniqueOrThrow({where:{id:incomplete.id}})).toMatchObject({processingStatus:"NEEDS_REVIEW",enquiryId:incompleteEnquiry.id});

    const integrity=await poll(1);
    expect(integrity.processingStatus).toBe("PROCESSING"); // Complete transfer: actual extraction still scheduled.
    expect(JSON.parse(integrity.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    const integrityEnquiry=await db.enquiry.findUniqueOrThrow({where:{id:integrity.enquiryId!}});
    expect(readAttachmentIntegrityDiagnostic(integrityEnquiry)).toMatchObject({kind:"ATTACHMENT_INTEGRITY_UNVERIFIED"});
    expect((await db.message.findUniqueOrThrow({where:{id:integrity.id}})).processingStatus).toBe("NEEDS_REVIEW");

    const complete=await poll(2);
    expect(complete.processingStatus).toBe("PROCESSING");
    expect(await db.enquiry.findUniqueOrThrow({where:{id:complete.enquiryId!}})).toMatchObject({status:"EXTRACTING"});
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    expect((await db.message.findUniqueOrThrow({where:{id:complete.id}})).processingStatus).toBe("PROCESSED");
    expect(await db.enquiryItem.count({where:{enquiryId:complete.enquiryId!}})).toBe(1);

    const records=await poll(3);
    expect(records).toMatchObject({processingStatus:"PROCESSED",classification:"BUSINESS_OTHER",enquiryId:null});
    expect(seen.some(x=>x.route==="records-pdf-unavailable"&&x.status===503)).toBe(true);
    const recovered=await poll(4);
    expect(seen.filter(r=>r.route==="temporarily-unavailable").map(r=>r.status)).toEqual([503,200]);
    expect(recovered).toMatchObject({processingStatus:"PROCESSING",classification:"RFQ"});
    expect(JSON.parse(recovered.rawMeta??"{}").attachmentFetchIncomplete).toBeUndefined();
    expect(await db.attachment.findMany({where:{messageId:recovered.id},select:{sha256:true,sizeBytes:true}}))
      .toEqual([{sha256:createHash("sha256").update(examples[4].files[0].bytes).digest("hex"),sizeBytes:examples[4].files[0].bytes.length}]);
    expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",payloadJson:{contains:recovered.enquiryId!}}})).toBe(1);
    expect(await runNextJob("native-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
    expect(await db.enquiryItem.findMany({where:{enquiryId:recovered.enquiryId!},select:{description:true,quantity:true,unit:true}}))
      .toEqual([{description:"M12 x 50mm hex bolt DIN 933 A2-70",quantity:16,unit:"pcs"}]);
    const afterRecovery=await totals();
    replayRecent=true;
    try { expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0}); }
    finally { replayRecent=false; }
    expect(await totals()).toEqual(afterRecovery);
    const manualFailure=await poll(5,"manual");
    expect(manualFailure).toMatchObject({processingStatus:"NEEDS_REVIEW",classification:"RFQ"});
    expect(seen.filter(x=>x.route==="manual-attachment")).toEqual([{route:"manual-attachment",status:503}]);
    expect(await db.backgroundJob.count({where:{type:"EXTRACT_ENQUIRY",payloadJson:{contains:manualFailure.enquiryId!}}})).toBe(0);
    expect(unexpected).toEqual([]);
    expect(await db.outboundMessage.count()).toBe(0);
    expect(await db.sourcingMessage.count()).toBe(0);
    expect(await db.approval.count()).toBe(0);
    expect((await db.sourcingPolicy.findFirstOrThrow()).pausedAt).toEqual(pause);
  })}finally{guard.mockRestore();}
},90000);
