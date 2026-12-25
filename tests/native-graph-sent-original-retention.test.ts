import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";

it("retains opted-in split Graph Sent originals without a legacy workflow; only paired native receipt can associate",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Sent original recording fixture",slug:"sent-retain-"+randomUUID()}})).id;
 const proc="proc@sent-fixture.invalid",sales="sales@sent-fixture.invalid",supplier="vendor@sent-fixture.invalid",sentAt=new Date(Date.now()-30000),ref="ENQ-FIXTURE-001";
 const make=(id:string,subject:string,body:string)=>({id,subject,internetMessageId:`<${id}@sent-fixture.invalid>`,conversationId:`thread-${id}`,isDraft:false,from:{emailAddress:{address:proc}},toRecipients:[{emailAddress:{address:supplier}}],ccRecipients:[],bccRecipients:[],hasAttachments:false,sentDateTime:sentAt.toISOString(),receivedDateTime:sentAt.toISOString(),body:{contentType:"text",content:body}});
 const manual=make("manual",`RFQ ${ref} RFQ-OLDTOKEN123`,"Can you quote 10 PCS M6 nuts? Earlier target AED 19.00.");
 const native=make("native",`RFQ ${ref} NATIVE`,"Quote 10 PCS M6 nuts and 20 PCS M8 nuts, AED delivered.");
 const copied=make("copied",native.subject,native.body.content);
 const old=make("old",manual.subject,manual.body.content);old.sentDateTime=new Date(sentAt.getTime()-7200000).toISOString();old.receivedDateTime=old.sentDateTime;
 let messages=[manual,native,copied,old];let mode:"normal"|"changed"|"wrong"|"envelope"="normal",round=1;const bodyReads:string[]=[];
 const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(u.origin).toBe("https://graph.microsoft.com");expect(init?.method??"GET").toBe("GET");
  const token=new Headers(init?.headers).get("authorization");expect(["Bearer sales-fixture","Bearer procurement-fixture"]).toContain(token);
  if(u.pathname.endsWith("/me"))return Response.json({id:token==="Bearer sales-fixture"?"sales-user":"proc-user",mail:token==="Bearer sales-fixture"?sales:proc});
  if(u.pathname.includes("/inbox/messages/delta"))return Response.json({value:[],"@odata.deltaLink":u.origin+u.pathname+"?$deltatoken=inbox"});
  expect(token).toBe("Bearer procurement-fixture");
  if(u.pathname.includes("/sentitems/messages/delta")){expect(u.searchParams.get("$select")??"").not.toMatch(/\bbody\b/);return Response.json({value:messages.map(({body: _body,...metadata})=>metadata),"@odata.deltaLink":u.origin+u.pathname+`?$deltatoken=sent-${round}`});}
  const id=decodeURIComponent(u.pathname.split("/").at(-1)!);bodyReads.push(id);const item=messages.find(m=>m.id===id);expect(item).toBeTruthy();
  return Response.json(id==="manual"&&mode==="wrong"?{...item,id:"other-resource"}:id==="manual"&&mode==="envelope"?{...item,subject:"Different fetched subject"}:id==="manual"&&mode==="changed"?{...item,body:{contentType:"text",content:"New conflicting price"}}:item);
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const config={folder:"inbox",initialSyncCompleted:true,grantedScopes:["Mail.Read","Mail.Send"],sendingEnabled:true};
  for(const [role,address,user,token] of [["SALES",sales,"sales-user","sales-fixture"],["PROCUREMENT",proc,"proc-user","procurement-fixture"]] as const)await saveMailboxConnection({role,provider:"MICROSOFT365",address,status:"CONNECTED",config:{...config,accountEmail:address,graphUserId:user,...(role==="PROCUREMENT"?{sentItemsSyncEnabled:true,sentItemsSyncEnabledAt:new Date(sentAt.getTime()-3600000).toISOString(),sentFolder:"sentitems"}:{})},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const vendor=await db.supplier.create({data:{organizationId:org,name:"Fixture Supplier",email:supplier,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const enq=await db.enquiry.create({data:{organizationId:org,publicRef:ref,channel:"MANUAL",rawText:"Earlier RFQ history",customerName:"Fixture Buyer",status:"SOURCING",currency:"AED"}});
  const oldQuote=await db.supplierQuote.create({data:{organizationId:org,supplierId:vendor.id,enquiryId:enq.id,token:randomUUID(),correlationToken:"OLDTOKEN123",status:"SENT",expiresAt:new Date(Date.now()+86400000)}});
  const operationKey="receipt-fixture-"+randomUUID(),thread=await db.supplierThread.create({data:{organizationId:org,enquiryId:enq.id,supplierId:vendor.id,supplierEmail:supplier,token:randomUUID(),correlationToken:randomUUID(),status:"AWAITING",subject:native.subject,providerMessageId:native.id,providerThreadId:native.conversationId,firstSentAt:sentAt}});
  const out=await db.outboundMessage.create({data:{organizationId:org,operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:supplier,subject:native.subject,body:native.body.content,status:"SENT",attempts:1,providerMessageId:native.id,providerThreadId:native.conversationId,sentAt}});
  const sent=await db.sourcingMessage.create({data:{organizationId:org,enquiryId:enq.id,threadId:thread.id,operationKey,kind:"RFQ_INITIAL",status:"SENT",recipient:supplier,senderAddress:proc,mailboxRole:"PROCUREMENT",subject:native.subject,body:native.body.content,providerMessageId:native.id,providerThreadId:native.conversationId,sentAt,outboundMessageId:out.id}});
  // An already durable paired delivery receipt is fixture setup, not a new send or claim of actual provider transmission.
  const safe=async()=>{expect(await db.supplierQuote.count()).toBe(1);expect(await db.supplierQuote.findUniqueOrThrow({where:{id:oldQuote.id}})).toEqual(oldQuote);expect(await db.supplierOffer.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(1);expect(await db.sourcingMessage.count()).toBe(1);expect(await db.approval.count()).toBe(0);expect(await db.aiUsage.count()).toBe(0);expect(await db.backgroundJob.count()).toBe(0);};
  const result=await syncEmailIntake({trigger:"poll"});expect(result,JSON.stringify(result)).toMatchObject({ok:true,processed:3,failed:0});
  const get=async(m:typeof manual)=>db.procurementEmailMessage.findFirstOrThrow({where:{externalMessageId:m.internetMessageId}});
  const m=await get(manual),n=await get(native),c=await get(copied);
  for(const [row,source] of [[m,manual],[n,native],[c,copied]] as const){expect(row.status).toBe("SOURCE_ONLY");expect(row.bodySummary).toBe(source.body.content);expect(JSON.parse(row.evidenceJson!).original.providerOriginal).toMatchObject({nativeId:source.id,rawBody:source.body.content,cc:[],bcc:[],hasAttachments:false,attachmentsCopied:false});expect(JSON.parse(row.evidenceJson!).commercialAuthority).toBe(false);}
  expect(m.enquiryId).toBeNull();expect(m.supplierId).toBeNull();expect(c.enquiryId).toBeNull();expect(c.supplierId).toBeNull();expect(n.enquiryId).toBe(enq.id);expect(n.supplierId).toBe(vendor.id);expect(JSON.parse(n.evidenceJson!).existingNativeDelivery).toMatchObject({sourcingMessageId:sent.id,nativeOutboundId:out.id});expect(bodyReads).not.toContain("old");await safe();
  round++;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});expect(await db.procurementEmailMessage.count()).toBe(3);expect(await get(manual)).toEqual(m);await safe();
  const cursor=async()=>JSON.parse((await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}})).configJson).sentDeltaLink;const beforeFailure=await cursor();
  messages=[manual];mode="changed";round++;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:false,processed:0,failed:1});expect(await get(manual)).toEqual(m);await safe();
  expect(await cursor()).toBe(beforeFailure);mode="wrong";round++;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:false,processed:0,failed:1});expect(await get(manual)).toEqual(m);await safe();
  expect(await cursor()).toBe(beforeFailure);mode="envelope";round++;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:false,processed:0,failed:1});expect(await get(manual)).toEqual(m);expect(await cursor()).toBe(beforeFailure);await safe();
  mode="normal";round++;expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,failed:0});await safe();
 });}finally{fetchMock.mockRestore();}
},90000);



