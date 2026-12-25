import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {terminalResetRecoveredMarker,terminalResetMarker,terminalResetKey,terminalResetDigest,terminalResetReason,TERMINAL_RESET_AUDIT_ACTION} from "../src/lib/email/terminalResetReceipt";

it.each([["GMAIL",false],["MICROSOFT365",false],["GMAIL",true],["MICROSOFT365",true]] as const)("acknowledges exact reset resource before routing, retries tamper, then advances %s cursor and retains newer incoming mail (inert raw %s)",async(provider,raw)=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const id=randomUUID(),org=(await rawDb.organization.create({data:{name:"Synthetic reset cursor",slug:"reset-cursor-"+id}})).id;
 const sales="sales@reset.test",proc="proc@reset.test",sender="vendor@reset.test",buyer="buyer@reset.test",oldNative="old-"+id,newProc="proc-"+id,newSales="sales-"+id;
 const external=(native:string)=>"<"+native+"@reset.test>",thread=(native:string)=>"thread-"+native,at=new Date(Date.now()-60000);
 const oldText="Original supplier price list. No order.",oldSubject="Old offer";
 const rawFile=Buffer.from([0,255,17,2,193,0,132,34,0,5,146,77]),opaqueName="opaque-data.bin";
 const rawHash=createHash("sha256").update(rawFile).digest("hex");
 // Test alteration of unsupported bytes independently of unchanged body.
 const wireFile=()=>tampered?Buffer.from([...rawFile.subarray(0,-1),78]):rawFile;
 const cursor=(r:string,n:number)=>"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?fixture="+r+"-"+n;
 let tampered=true;const unexpected:string[]=[];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),token=new Headers(init?.headers).get("Authorization");
  const role=token==="Bearer reset-sales"?"SALES":token==="Bearer reset-proc"?"PROCUREMENT":null;if(!role){unexpected.push(u.origin+u.pathname);throw Error("Unapproved fixture access");}
  const address=role==="SALES"?sales:proc,ids=role==="SALES"?[newSales]:[oldNative,newProc];
  const payload=(n:string)=>({from:n===newSales?buyer:sender,to:address,subject:n===oldNative?oldSubject:n===newSales?"New buyer request":"New supplier evidence",body:n===oldNative?(tampered&&!raw?oldText+" Changed.":oldText):n===newSales?"Please quote 3 M6 hex nuts PCS.":"A new unrelated catalogue notice.",time: n===oldNative?at:new Date(at.getTime()+1000)});
  if(provider==="GMAIL"&&u.origin==="https://gmail.googleapis.com"){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:address,historyId:"200"});
   if(u.pathname.endsWith("/history"))return Response.json({history:[{id:"150",messagesAdded:ids.map(id=>({message:{id,labelIds:["INBOX"]}}))}],historyId:"200"});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:ids.map(id=>({id}))});
   const n=ids.find(i=>u.pathname.endsWith("/"+i));if(n){const p=payload(n),h=[{name:"Message-ID",value:external(n)},{name:"From",value:p.from},{name:"To",value:p.to},{name:"Subject",value:p.subject}],body={mimeType:"text/plain",body:{data:Buffer.from(p.body).toString("base64url")}};
   const content=raw&&n===oldNative?{mimeType:"multipart/mixed",headers:h,parts:[body,{mimeType:"application/octet-stream",filename:opaqueName,body:{data:wireFile().toString("base64url"),size:wireFile().length}}]}:{...body,headers:h};
   return Response.json({id:n,threadId:thread(n),labelIds:["INBOX"],internalDate:String(p.time.valueOf()),payload:content});}
  }
  if(provider==="MICROSOFT365"&&u.origin==="https://graph.microsoft.com"){
   if(u.pathname.endsWith("/me"))return Response.json({id:"account-"+role,mail:address});
   if(u.pathname.endsWith("/messages/delta"))return Response.json({value:ids.map(n=>{const p=payload(n);return {id:n,conversationId:thread(n),internetMessageId:external(n),subject:p.subject,from:{emailAddress:{address:p.from}},toRecipients:[{emailAddress:{address:p.to}}],receivedDateTime:p.time.toISOString(),hasAttachments:raw&&n===oldNative,body:{contentType:"text",content:p.body}};}),"@odata.deltaLink":cursor(role,2)});
   if(raw&&u.pathname.endsWith("/messages/"+oldNative+"/attachments"))return Response.json({value:[{"@odata.type":"#microsoft.graph.fileAttachment",id:"opaque",name:opaqueName,contentType:"application/octet-stream",isInline:false,size:wireFile().length,contentBytes:wireFile().toString("base64")}]});
  }
  unexpected.push(u.origin+u.pathname);throw Error("Not a fixture endpoint");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  for(const [role,address,token] of [["SALES",sales,"reset-sales"],["PROCUREMENT",proc,"reset-proc"]] as const){
   const config=provider==="GMAIL"?{accountEmail:address,googleSubject:"account-"+role,historyId:"100",initialSyncCompleted:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]}:{accountEmail:address,graphUserId:"account-"+role,deltaLink:cursor(role,1),initialSyncCompleted:true,folder:"inbox",grantedScopes:["Mail.Read"]};
   await saveMailboxConnection({role,address,provider,status:"CONNECTED",config,secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,pausedAt:at,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  const oldConversation=await db.conversation.create({data:{organizationId:org,channel:"EMAIL",externalId:thread(oldNative)}});
  const original=await db.message.create({data:{organizationId:org,channel:"EMAIL",direction:"INBOUND",conversationId:oldConversation.id,externalMessageId:external(oldNative),fromAddress:sender,toAddress:proc,subject:oldSubject,body:oldText,bodyHash:createHash("sha256").update(oldText).digest("hex"),bodyRetained:true,rawMeta:JSON.stringify(raw?{attachmentFetchIncomplete:true}:{}),receivedAt:at,processingStatus:"PROCESSED"},include:{conversation:true,attachments:true}});
  const boxes=await db.mailboxConnection.findMany({select:{id:true,organizationId:true,provider:true,role:true,address:true,status:true,configJson:true}}),resetRef="reset-"+id;
  const box=boxes.find(b=>b.role==="PROCUREMENT")!;
  const marker=raw?await terminalResetRecoveredMarker(original,boxes,resetRef,{organizationId:org,connectionId:box.id,role:box.role,provider,mailboxAddress:proc,nativeId:oldNative,externalMessageId:external(oldNative),internetMessageId:external(oldNative),threadId:thread(oldNative),from:sender,toAddress:proc,subject:oldSubject,body:oldText,bodyHtml:null,receivedAt:at,providerReceivedAt:at,complete:false,providerAuthFailed:false,attachments:[],rawComplete:true,rawAttachments:[{filename:opaqueName,sizeBytes:rawFile.length,sha256:rawHash}]}):terminalResetMarker(original,boxes,resetRef);
  expect(marker?.complete).toBe(true);if(raw)expect(marker?.recovered?.rawAttachmentProof).toBe(true);const k=terminalResetKey(original.externalMessageId);
  await db.$transaction(async tx=>{
   await tx.appSetting.create({data:{organizationId:org,key:k,value:JSON.stringify(marker!)}});
   await tx.auditLog.create({data:{organizationId:org,entityType:"Message",entityId:original.id,action:TERMINAL_RESET_AUDIT_ACTION,metaJson:JSON.stringify({key:k,digest:terminalResetDigest(marker!),resetRef})}});
   await tx.message.update({where:{id:original.id},data:{enquiryId:null,processingStatus:"IGNORED",skipReason:terminalResetReason(resetRef)}});
  });
  const state=async()=>{const b=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}}),cfg=JSON.parse(b.configJson);return {status:b.status,cursor:provider==="GMAIL"?cfg.historyId:cfg.deltaLink};};
  const first=await syncEmailIntake({trigger:"poll"});expect(first.ok).toBe(false);expect(first.detail).toContain("TERMINAL_RESET_SOURCE_RETRY");
  expect(await state()).toEqual({status:"CONNECTED",cursor:provider==="GMAIL"?"100":cursor("PROCUREMENT",1)});
  expect(await db.message.findUniqueOrThrow({where:{id:original.id}})).toMatchObject({processingStatus:"IGNORED",enquiryId:null});
  expect(await db.supplierEmailReply.count({where:{externalMessageId:external(oldNative)}})).toBe(0);
  tampered=false;
  const second=await syncEmailIntake({trigger:"poll"});expect(second,second.detail).toMatchObject({ok:true,failed:0});expect(await state()).toEqual({status:"CONNECTED",cursor:provider==="GMAIL"?"200":cursor("PROCUREMENT",2)});
  expect(await db.message.findFirst({where:{externalMessageId:external(newSales)}})).not.toBeNull();
  expect(await db.message.findFirst({where:{externalMessageId:external(newProc)}})).not.toBeNull();
  expect(await db.message.count({where:{externalMessageId:external(oldNative)}})).toBe(1);
  expect(await db.supplierEmailReply.count({where:{externalMessageId:external(oldNative)}})).toBe(0);
  expect(await db.outboundMessage.count()+await db.supplierOffer.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.aiUsage.count()).toBe(0);
  expect((await db.sourcingPolicy.findFirstOrThrow()).pausedAt).toEqual(at);
  console.log("TERMINAL_RESET_PROVIDER_CURSOR "+JSON.stringify({provider,rawAttachmentProof:raw,changedReplayRejected:true,exactReplayAcknowledged:true,newSalesRetained:true,newProcurementRetained:true,cursorAdvanced:true,oldSourceOnly:true,commercialEffects:0,modelCalls:0}));
 });expect(unexpected).toEqual([]);}finally{mock.mockRestore();}
},60000);