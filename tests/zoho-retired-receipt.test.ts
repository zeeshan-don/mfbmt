import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveIntegration} from "../src/lib/integrations/store";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {env} from "../src/lib/env";
import {syncZohoInbox} from "../src/lib/email/zoho";

it("retains ordinary Zoho Sales and Procurement receipts on only their authenticated account, never acknowledges missing files/content or calls a legacy model",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Zoho recording fixture",slug:"zoho-fixture-"+randomUUID()}})).id;
 const other=(await rawDb.organization.create({data:{name:"Other Zoho fixture",slug:"zoho-other-"+randomUUID()}})).id;
 const legacy=(await rawDb.organization.create({data:{name:"Single Zoho fixture",slug:"zoho-legacy-"+randomUUID()}})).id;
 const sales="sales@zoho-fixture.invalid",proc="proc@zoho-fixture.invalid",foreign="other@zoho-fixture.invalid",single="single@zoho-fixture.invalid",now=Date.now()-1000;
 const accounts:Record<string,{id:string;address:string}>={sales:{id:"1001",address:sales},proc:{id:"1002",address:proc},other:{id:"2001",address:foreign},legacy:{id:"3001",address:single}};
 const items={sales:[
  {messageId:"501",fromAddress:"newbuyer@fixture.invalid",subject:"Request for quotation",threadId:"4001",receivedTime:String(now),hasAttachment:"0",folderId:"10"},
  {messageId:"502",fromAddress:"another@fixture.invalid",subject:"Attached schedule",threadId:"4002",receivedTime:String(now),hasAttachment:"1",folderId:"10"},
  {messageId:"503",fromAddress:"unavailable@fixture.invalid",subject:"Request for quotation",threadId:"4003",receivedTime:String(now),hasAttachment:"0",folderId:"10"},
 ],proc:[{messageId:"601",fromAddress:"supplier@fixture.invalid",subject:"Quotation",threadId:"5001",receivedTime:String(now),hasAttachment:false,folderId:"10"}],other:[],legacy:[{messageId:"701",fromAddress:"newbuyer@fixture.invalid",subject:"Request for quotation",threadId:"6001",receivedTime:String(now),hasAttachment:false,folderId:"10"}]};
 const bodies:Record<string,string>={"501":"Please quote 10 PCS M6 nuts.","502":"Please quote the attached schedule.","601":"Our unit price is AED 1.90.","701":"Please quote 15 PCS bolts."};
 const requests:Array<{token:string;route:string}>=[];let foreignMismatch=false,changed=false;
 const guard=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  expect(url.origin).toBe(new URL(env.ZOHO_API_URL).origin);expect(init?.method??"GET").toBe("GET");
  const token=new Headers(init?.headers).get("Authorization")?.replace("Zoho-oauthtoken ","")??"";
  const a=accounts[token];expect(a).toBeTruthy();const route=url.pathname;requests.push({token,route});
  if(route==="/api/accounts"){
   const actual=token==="other"&&foreignMismatch?accounts.sales:a;
   return Response.json({data:[{accountId:actual.id,emailAddress:actual.address},{accountId:"9999",emailAddress:"decoy@fixture.invalid"}]});
  }
  expect(route.startsWith("/api/accounts/"+a.id+"/")).toBe(true);
  if(route.endsWith("/folders"))return Response.json({data:[{folderId:"10",folderName:"Inbox"},{folderId:"20",folderName:"Sent"}]});
  if(route.endsWith("/messages/view")){expect(url.searchParams.get("folderId")).toBe("10");return Response.json({data:items[token as keyof typeof items]});}
  const m=/\/folders\/10\/messages\/(\d+)\/content$/.exec(route);
  expect(m).toBeTruthy();if(m![1]==="503")return new Response("Unavailable",{status:503});
  return Response.json({data:{messageId:m![1],textContent:changed&&m![1]==="501"?"Changed source must not overwrite":bodies[m![1]]}});
 });
 try{
  await runWithTenant({organizationId:org,source:"test"},async()=>{
   for(const role of ["SALES","PROCUREMENT"] as const){const key=role==="SALES"?"sales":"proc",a=accounts[key];
     await saveMailboxConnection({role,provider:"ZOHO_MAIL",address:a.address,status:"CONNECTED",config:{accountEmail:a.address,accountId:a.id},secrets:{ACCESS_TOKEN:key,EXPIRES_AT:String(Date.now()+3600000)}});
   }
   // A stale global legacy identity must not override the actual split account.
   await saveIntegration({key:"ZOHO_MAIL",status:"CONNECTED",config:{accountId:"9999",accountEmail:"decoy@fixture.invalid"}});
   const result=await syncEmailIntake({trigger:"poll"});
   expect(result.ok).toBe(false);expect(result.processed).toBe(2);expect(result.failed).toBe(2);
   const [buyer,partial,reply]=await Promise.all(["501","502","601"].map(externalMessageId=>db.message.findFirstOrThrow({where:{externalMessageId}})));
   expect(buyer).toMatchObject({body:bodies["501"],enquiryId:null,processingStatus:"QUEUED",receivedAt:new Date(now)});
   expect(JSON.parse(buyer.rawMeta!).nativeSalesOrigin).toBeUndefined();
   expect(JSON.parse(buyer.rawMeta!).zohoRetentionReceipt).toMatchObject({v:1,nativeId:"501",complete:true,accountDigest:expect.stringMatching(/^[a-f0-9]{64}$/)});
   expect(JSON.stringify(JSON.parse(buyer.rawMeta!).zohoRetentionReceipt)).not.toContain("ACCESS_TOKEN");
   expect(partial).toMatchObject({body:bodies["502"],enquiryId:null});
   expect(JSON.parse(partial.rawMeta!).attachmentFetchIncomplete).toBe(true);
   expect(reply).toMatchObject({body:bodies["601"],enquiryId:null,processingStatus:"NEEDS_REVIEW",receivedAt:new Date(now)});
   const marker=JSON.parse(reply.rawMeta!).parkedProcurementReceipt;
   expect(marker).toMatchObject({provider:"ZOHO_MAIL",nativeId:"601",providerThreadId:"5001",internetMessageId:null,inReplyTo:null,references:null,mailboxRole:"PROCUREMENT",mailboxAddress:proc});
   expect(marker.connectionId).toBeTruthy();
   expect(await db.message.count({where:{externalMessageId:"503"}})).toBe(0);
   for(let i=0;i<2;i++)expect(await runNextJob("zoho-native-hold",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
   expect(await db.message.findUniqueOrThrow({where:{id:buyer.id}})).toMatchObject({enquiryId:null,processingStatus:"NEEDS_REVIEW"});
   expect(await db.enquiry.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(await db.customerAcceptanceReview.count()).toBe(0);
   expect(await db.aiUsage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
   expect(await runNextJob("zoho-native-hold",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:false});
   const before=await db.message.count();const repeated=await syncEmailIntake({trigger:"poll"});
   expect(repeated.processed).toBe(0);expect(repeated.failed).toBe(2);expect(await db.message.count()).toBe(before);
   changed=true;const mismatch=await syncEmailIntake({trigger:"poll"});
   expect(mismatch.processed).toBe(0);expect(mismatch.failed).toBe(3);expect(await db.message.count()).toBe(before);
   expect((await db.message.findUniqueOrThrow({where:{id:buyer.id}})).body).toBe(bodies["501"]);changed=false;
  });
  await runWithTenant({organizationId:other,source:"test"},async()=>{
   await saveMailboxConnection({role:"SALES",provider:"ZOHO_MAIL",address:foreign,status:"CONNECTED",config:{accountEmail:foreign,accountId:"2001"},secrets:{ACCESS_TOKEN:"other",EXPIRES_AT:String(Date.now()+3600000)}});
   foreignMismatch=true;const before=requests.length;
   const res=await syncEmailIntake({trigger:"poll"});
   expect(res.ok).toBe(false);expect(requests.slice(before).every(x=>x.route==="/api/accounts")).toBe(true);
   expect(await db.message.count()).toBe(0);
   const direct=await syncZohoInbox({token:"other",accountId:"1001",config:{accountId:"1001",accountEmail:sales},maxMessages:10,scope:{connectionId:"bogus-id",role:"SALES",address:sales}});
   expect(direct.failed).toBe(1);expect(await db.message.count()).toBe(0);
  });
  const oldClient=env.ZOHO_CLIENT_ID;
  try{env.ZOHO_CLIENT_ID="fixture-only";
   await runWithTenant({organizationId:legacy,source:"test"},async()=>{
    await saveIntegration({key:"ZOHO_MAIL",status:"CONNECTED",config:{accountId:"3001",accountEmail:single},
      secrets:{ACCESS_TOKEN:"legacy",EXPIRES_AT:String(Date.now()+3600000)}});
    expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1});
    const msg=await db.message.findFirstOrThrow({where:{externalMessageId:"701"}});
    expect(msg.body).toBe(bodies["701"]);expect(JSON.parse(msg.rawMeta!).zohoRetentionReceipt).toMatchObject({v:1,nativeId:"701",connectionId:null,complete:true});
    expect(await runNextJob("zoho-single-hold",{organizationId:legacy,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
    expect((await db.message.findUniqueOrThrow({where:{id:msg.id}})).enquiryId).toBeNull();
    expect(await db.aiUsage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
   });
  }finally{env.ZOHO_CLIENT_ID=oldClient;}
 }finally{guard.mockRestore();}
},90000);
