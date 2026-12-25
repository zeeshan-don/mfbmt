import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {processInboundMessage} from "../src/lib/workflow/enquiry";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {isUnlinkedNativeSalesMail} from "../src/lib/procurement/newSalesEnvelope";

it("a verified never-seen Sales sender enters native intake via Gmail; a historical reference is not reassigned",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"New Sales envelope",slug:"new-sales-"+randomUUID()}})).id;
 const sales="sales@envelope-fixture.test",proc="proc@envelope-fixture.test",from="brand-new@buyer-fixture.test",now=String(Date.now()-3000);
 const body="Please quote the attached technical demand list. Price and delivery requested.",subject="New technical enquiry",csv=Buffer.from("Description,Quantity,Unit\nSteel bracket,4,PCS\n"),nativeId="fixture-resource",header="<fixture-message@fixture.test>",thread="new-provider-thread";
 const unexpected:string[]=[];
 const wire=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url);
  const token=new Headers(init?.headers).get("Authorization"),isSales=token==="Bearer fixture-sales",allowed=isSales||token==="Bearer fixture-proc";
  if(u.hostname==="gmail.googleapis.com"&&allowed){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isSales?sales:proc,historyId:"100"});
   if(u.pathname.endsWith("/history"))return Response.json({historyId:"100",history:[]});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:isSales?[{id:nativeId}]:[]});
   if(isSales&&u.pathname.endsWith("/"+nativeId))return Response.json({id:nativeId,threadId:thread,labelIds:["INBOX"],internalDate:now,payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:from},{name:"To",value:sales},{name:"Subject",value:subject},{name:"Message-ID",value:header}],parts:[{mimeType:"text/plain",body:{data:Buffer.from(body).toString("base64url")}},{mimeType:"text/csv",filename:"demand.csv",body:{data:csv.toString("base64url"),size:csv.length}}]}});
  }
  unexpected.push(u.hostname+u.pathname);throw Error("Unapproved synthetic request");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  for(const [role,address,token] of [["SALES",sales,"fixture-sales"],["PROCUREMENT",proc,"fixture-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  const p=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:12,monthlyAed:20,research:false,outreach:false})!;await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(p)}});
  const i={provider:"GMAIL" as const,nativeConnectionId:box.id,providerNativeReplyId:nativeId,externalMessageId:header,internetMessageId:header,providerThreadId:thread,from,subject,body,providerReceivedAt:new Date(Number(now)),receivedAt:new Date(Number(now)),mailboxRole:"SALES",mailboxAddress:sales};
  expect(await isUnlinkedNativeSalesMail(i)).toBe(true);
  for(const change of [{inReplyTo:"old-parent"},{references:"old-reference"},{nativeConnectionId:"other"},{subject:"Re: [ARGUS-RFQ:abcdef]"}])expect(await isUnlinkedNativeSalesMail({...i,...change})).toBe(false);
  expect(await db.contact.count()).toBe(0);
  const result=await syncEmailIntake({trigger:"poll"});expect(result).toMatchObject({ok:true});
  const original=await db.message.findFirstOrThrow({where:{externalMessageId:header},include:{attachments:true}});
  expect(original.body).toBe(body);expect(original.attachments.map(f=>f.filename)).toEqual(["demand.csv"]);
  let enq=original.enquiryId,admission="already processed";if(!enq){const admitted=await processInboundMessage(original.id);enq=admitted.enquiryId??null;admission=admitted.outcome;}
  expect(enq,JSON.stringify({admission,sourceStatus:original.processingStatus,sourceReason:original.skipReason,nativeOrigin:JSON.parse(original.rawMeta??"{}").nativeSalesOrigin??null})).toBeTruthy();expect(await db.appSetting.findFirst({where:{key:"procurement.case.triage.v1:"+enq}})).toBeTruthy();
  expect(await db.supplierEmailReply.count()+await db.supplierOffer.count()+await db.outboundMessage.count()).toBe(0);
 });expect(unexpected).toEqual([]);}finally{wire.mockRestore();}
},60000);

