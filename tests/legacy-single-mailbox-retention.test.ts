import {expect,it,vi} from "vitest";
import {randomUUID,createHash} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveIntegration} from "../src/lib/integrations/store";
import {env} from "../src/lib/env";
import {syncEmailIntake} from "../src/lib/email/sync";
import {readLegacySingleMailboxSources} from "../src/lib/email/legacySingleMailboxSource";
import {readAttachment} from "../src/lib/storage";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it.each(["GMAIL","MICROSOFT365"] as const)("normal legacy %s single-mailbox sync retains exact owner-only originals, no commercial execution, and retries partial packets",async provider=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Single mailbox archive fixture",slug:"single-archive-"+randomUUID()}})).id;
 const other=(await rawDb.organization.create({data:{name:"Other fixture",slug:"single-archive-other-"+randomUUID()}})).id;
 const account="legacy@single.invalid",now=Date.now()-20_000,html="<p>Please find original <strong>commercial correspondence</strong>.</p><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Steel fastener</td><td>12</td></tr></table>",bytes=Buffer.from("Description,Qty,Unit\nSteel fastener,12,PCS\n");
 const entries=[{id:"sales",subject:"Please quote attached items",from:"buyer@single.invalid",body:"Please quote 12 PCS of steel fasteners.",file:false,rich:false},{id:"supplier",subject:"Re: RFQ 0001 quotation",from:"supplier@single.invalid",body:html,file:true,rich:true},{id:"po",subject:"Re: PO 0001 acknowledgement",from:"supplier@single.invalid",body:"We acknowledge the order reference.",file:false,rich:false}];
 const settings={GMAIL_CLIENT_ID:env.GMAIL_CLIENT_ID,MICROSOFT_CLIENT_ID:env.MICROSOFT_CLIENT_ID,GMAIL_PUBSUB_TOPIC:env.GMAIL_PUBSUB_TOPIC,GRAPH_WEBHOOK_CLIENT_STATE:env.GRAPH_WEBHOOK_CLIENT_STATE,EMAIL_INTAKE_PROVIDER:env.EMAIL_INTAKE_PROVIDER};
 env.GMAIL_CLIENT_ID="fixture-client";env.MICROSOFT_CLIENT_ID="fixture-client";env.GMAIL_PUBSUB_TOPIC="projects/fixture/topics/fixture";env.GRAPH_WEBHOOK_CLIENT_STATE="";env.EMAIL_INTAKE_PROVIDER=provider==="GMAIL"?"gmail":"microsoft365";
 let round=1;const calls:string[]=[];const graphBase="https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta",startCursor=graphBase+"?old=1",newCursor=graphBase+"?latest=1";
 resetRecordedTransportMessages();
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
 const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),path=url.pathname;calls.push(path);expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-only");
 if(provider==="GMAIL"&&url.origin==="https://gmail.googleapis.com"){
  const route=path.replace("/gmail/v1/users/me/","");if(route==="profile")return Response.json({emailAddress:account,historyId:"200"});if(route==="history")return Response.json({history:[{messagesAdded:entries.map(e=>({message:{id:e.id}}))}]});if(route==="watch")return Response.json({historyId:"200",expiration:String(Date.now()+86400000)});
  if(route==="messages/supplier/attachments/file")return round===1?new Response("fixture temporary transfer failure",{status:503}):Response.json({data:bytes.toString("base64url")});
  const e=entries.find(x=>route==="messages/"+x.id);if(e){const headers=[{name:"From",value:e.from},{name:"To",value:account},{name:"Subject",value:e.subject},{name:"Message-ID",value:`<${e.id}@single.invalid>`},...(e.id==="sales"?[]:[{name:"In-Reply-To",value:"<actual-historical-parent@single.invalid>"}])],part={mimeType:e.rich?"text/html":"text/plain",body:{data:Buffer.from(e.body).toString("base64url")}};return Response.json({id:e.id,threadId:"thread-"+e.id,internalDate:String(now),labelIds:["INBOX"],payload:e.file?{mimeType:"multipart/mixed",headers,parts:[part,{mimeType:"text/csv",filename:"original.csv",body:{attachmentId:"file",size:bytes.length}}]}:{...part,headers}});}
 }
 if(provider==="MICROSOFT365"&&url.origin==="https://graph.microsoft.com"){
  if(path==="/v1.0/me")return Response.json({id:"fixture-graph-identity",mail:account});
  if(path.endsWith("/messages/delta")){expect(new Headers(init?.headers).get("Prefer")).toContain('outlook.body-content-type="html"');return Response.json({value:entries.map(e=>({id:e.id,conversationId:"thread-"+e.id,internetMessageId:`<${e.id}@single.invalid>`,subject:e.subject,from:{emailAddress:{address:e.from}},toRecipients:[{emailAddress:{address:account}}],receivedDateTime:new Date(now).toISOString(),hasAttachments:e.file,body:{contentType:e.rich?"html":"text",content:e.body},internetMessageHeaders:e.id==="sales"?[]:[{name:"In-Reply-To",value:"<actual-historical-parent@single.invalid>"}]})),"@odata.deltaLink":newCursor});}
  if(path.endsWith("/messages/supplier/attachments"))return round===1?new Response("fixture temporary transfer failure",{status:503}):Response.json({value:[{"@odata.type":"#microsoft.graph.fileAttachment",id:"file",name:"original.csv",contentType:"text/csv",size:bytes.length,contentBytes:bytes.toString("base64"),isInline:false}]});
 }
 throw Error("Unexpected network path in recording-only fixture: "+path);
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const owner=await db.user.create({data:{organizationId:org,role:"OWNER",isActive:true,name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}}),staff=await db.user.create({data:{organizationId:org,role:"STAFF",isActive:true,name:"Staff",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}});
 await saveIntegration({key:provider,status:"CONNECTED",accountLabel:account,secrets:{ACCESS_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)},config:{accountEmail:account,...(provider==="GMAIL"?{historyId:"100"}:{deltaLink:startCursor,folder:"inbox",graphUserId:"fixture-graph-identity",sentItemsSyncEnabled:true})}});
 const readConfig=async()=>JSON.parse((await db.integration.findFirstOrThrow({where:{organizationId:org,key:provider}})).configJson);
 const first=await syncEmailIntake({trigger:"poll"});expect(first.ok).toBe(false);expect(first.failed).toBe(1);expect((await readConfig())[provider==="GMAIL"?"historyId":"deltaLink"]).toBe(provider==="GMAIL"?"100":startCursor);expect(await db.message.count({where:{organizationId:org}})).toBe(2);
 round=2;const second=await syncEmailIntake({trigger:"poll"});expect(second).toMatchObject({ok:true,processed:1,skipped:2,failed:0});expect((await readConfig())[provider==="GMAIL"?"historyId":"deltaLink"]).toBe(provider==="GMAIL"?"200":newCursor);
 const third=await syncEmailIntake({trigger:"poll"});expect(third).toMatchObject({ok:true,processed:0,skipped:3,failed:0});
 const rows=await db.message.findMany({where:{organizationId:org},include:{attachments:true}});expect(rows).toHaveLength(3);expect(rows.every(r=>r.processingStatus==="NEEDS_REVIEW"&&r.enquiryId===null&&JSON.parse(r.rawMeta??"null").parkedProcurementReceipt.mailboxRole===null)).toBe(true);
 const rich=rows.find(x=>x.subject===entries[1].subject)!;expect(rich.attachments).toHaveLength(2);expect(rich.bodyTablesJson).toContain("Steel fastener");const original=rich.attachments.find(a=>a.filename==="original.csv")!,markup=rich.attachments.find(a=>a.filename.startsWith("argus-original-html-"))!;expect(await readAttachment(original.storagePath)).toEqual(bytes);expect(await readAttachment(markup.storagePath)).toEqual(Buffer.from(html));
 expect(await readLegacySingleMailboxSources(org,owner.id)).toHaveLength(3);expect(await readLegacySingleMailboxSources(org,staff.id)).toHaveLength(0);expect(await runWithTenant({organizationId:other,source:"test"},()=>readLegacySingleMailboxSources(org,owner.id))).toHaveLength(0);
 expect(await db.enquiry.count({where:{organizationId:org}})).toBe(0);expect(await db.backgroundJob.count({where:{organizationId:org}})).toBe(0);expect(await db.supplierEmailReply.count({where:{organizationId:org}})).toBe(0);expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);expect(await db.salesOrder.count({where:{organizationId:org}})).toBe(0);expect(await db.aiUsage.count({where:{organizationId:org}})).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
 const saved=await db.integration.findFirstOrThrow({where:{organizationId:org,key:provider}});await db.integration.update({where:{id:saved.id},data:{configJson:JSON.stringify({...JSON.parse(saved.configJson),accountEmail:"different@single.invalid"})}});expect(await readLegacySingleMailboxSources(org,owner.id)).toHaveLength(0);
 console.log("LEGACY_SINGLE_MAILBOX_RECEIPT "+JSON.stringify({provider,first,second,third,rows:rows.length,rawHtmlSha:createHash("sha256").update(html).digest("hex"),attachmentSha:original.sha256,ownerVisible:3,staffVisible:0,changedAccountVisible:0,commercialEffects:0,modelCalls:0,sent:0}));
 });}finally{Object.assign(env,settings);vi.unstubAllGlobals();}
},120000);
