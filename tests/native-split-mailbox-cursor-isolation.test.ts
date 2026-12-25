import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
it("keeps split Graph native mailbox cursors independent across one provider failure, recovery and role disconnection",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Split cursor fixture",slug:"split-cursor-"+randomUUID()}})).id,ap="https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta",sales="sales@cursor.test",proc="proc@cursor.test";
 const cursor=(role:string,n:number)=>ap+"?fixture="+role+"-"+n;
 let failProc=false;const increment={SALES:0,PROCUREMENT:0};const seen:string[]=[];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),token=new Headers(init?.headers).get("Authorization"),role=token==="Bearer cursor-sales"?"SALES":token==="Bearer cursor-proc"?"PROCUREMENT":null;
  if(u.origin!=="https://graph.microsoft.com"||!role)throw Error("No provider traffic outside controlled fixture");
  if(u.pathname.endsWith("/me"))return Response.json({id:"fixture-"+role,mail:role==="SALES"?sales:proc});
  expect(u.pathname).toBe("/v1.0/me/mailFolders/inbox/messages/delta");expect(u.searchParams.get("fixture")).toBe(role+"-"+increment[role]);seen.push(role);
  if(failProc&&role==="PROCUREMENT")return Response.json({error:{message:"Fixture Procurement outage"}},{status:503});
  increment[role]++;return Response.json({value:[],"@odata.deltaLink":cursor(role,increment[role])});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  for(const [role,address,token] of [["SALES",sales,"cursor-sales"],["PROCUREMENT",proc,"cursor-proc"]] as const)await saveMailboxConnection({role,provider:"MICROSOFT365",address,status:"CONNECTED",config:{accountEmail:address,graphUserId:"fixture-"+role,folder:"inbox",initialSyncCompleted:true,deltaLink:cursor(role,0),grantedScopes:["Mail.Read"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const state=async(role:"SALES"|"PROCUREMENT")=>{const row=await db.mailboxConnection.findFirstOrThrow({where:{role}});return {status:row.status,cursor:JSON.parse(row.configJson).deltaLink,lastError:row.lastError};};
  expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);expect(await state("SALES")).toMatchObject({status:"CONNECTED",cursor:cursor("SALES",1)});expect(await state("PROCUREMENT")).toMatchObject({status:"CONNECTED",cursor:cursor("PROCUREMENT",1)});
  failProc=true;const outage=await syncEmailIntake({trigger:"poll"}),statuses=new Map(outage.mailboxes?.map(x=>[x.role,x.ok]));expect(statuses.get("SALES")).toBe(true);expect(statuses.get("PROCUREMENT")).toBe(false);expect(await state("SALES")).toMatchObject({status:"CONNECTED",cursor:cursor("SALES",2)});expect(await state("PROCUREMENT")).toMatchObject({status:"NEEDS_ATTENTION",cursor:cursor("PROCUREMENT",1)});expect((await state("PROCUREMENT")).lastError).toBeTruthy();
  failProc=false;expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);expect(await state("SALES")).toMatchObject({status:"CONNECTED",cursor:cursor("SALES",3)});expect(await state("PROCUREMENT")).toMatchObject({status:"CONNECTED",cursor:cursor("PROCUREMENT",2)});
  await saveMailboxConnection({role:"PROCUREMENT",provider:"MICROSOFT365",address:proc,status:"DISCONNECTED",config:{accountEmail:proc,graphUserId:"fixture-PROCUREMENT"}});const before=seen.length;expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);expect(seen.slice(before)).toEqual(["SALES"]);expect(await state("SALES")).toMatchObject({status:"CONNECTED",cursor:cursor("SALES",4)});expect((await state("PROCUREMENT")).status).toBe("DISCONNECTED");
  expect(await db.message.count()+await db.backgroundJob.count()+await db.outboundMessage.count()+await db.supplierOffer.count()+await db.purchaseOrder.count()).toBe(0);
  console.log("NATIVE_SPLIT_CURSOR_RECEIPT "+JSON.stringify({salesSuccessDuringProcurementFailure:true,procurementCursorPreserved:true,procurementRecovered:true,disconnectedTokenUnused:true,commercialEvents:0}));
 });}finally{mock.mockRestore();}
},45000);
