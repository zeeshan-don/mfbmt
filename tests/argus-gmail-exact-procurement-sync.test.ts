import {afterEach,beforeEach,expect,it,vi} from "vitest";
const m=vi.hoisted(()=>({rows:vi.fn(),token:vi.fn(),persist:vi.fn(),active:vi.fn(),tenant:vi.fn(),mutex:vi.fn(),audit:vi.fn(),supplier:vi.fn(),inbound:vi.fn(),issuedRows:vi.fn()}));
vi.mock("../src/lib/email/mailboxes",()=>({listMailboxConnections:m.rows,getMailboxAccessToken:m.token,updateMailboxPollState:m.persist}));
vi.mock("../src/lib/email/send",()=>({activeEmailProvider:m.active}));
vi.mock("../src/lib/tenant",()=>({requireTenantId:m.tenant}));
vi.mock("../src/lib/concurrency/mutex",()=>({withMutex:m.mutex}));
vi.mock("../src/lib/workflow/enquiry",()=>({isSenderExcluded:async()=>({excluded:false}),ingestInboundMessage:m.inbound}));
vi.mock("../src/lib/email/terminalResetRouting",()=>({routeTerminalResetPacket:async()=>"none"}));
vi.mock("../src/lib/workflow/supplierReply",()=>({ingestSupplierReply:m.supplier}));
vi.mock("../src/lib/orders/customerAcceptance",()=>({ingestCustomerAcceptanceReply:async()=>({handled:false})}));
vi.mock("../src/lib/orders/customerCounteroffer",()=>({ingestCustomerCounterofferReply:async()=>({handled:false})}));
vi.mock("../src/lib/audit",()=>({writeAudit:m.audit}));
vi.mock("../src/lib/db",()=>({db:{sourcingMessage:{findMany:m.issuedRows}},rawDb:{}}));
import {syncEmailIntake} from "../src/lib/email/sync";
const org="argus-mailtrial-gmail-native",marker="ba".repeat(16),ref="[ARGUS-RFQ:"+"1".repeat(32)+"]",mid="<supplier-authorized@fixture.test>";
const tag="[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:SUPPLIER] "+ref;
function setup(kind:"valid"|"changed-thread"|"changed-subject"|"changed-parent"|"forwarded"|"revoked"|"wrong-role"){
 const route={mode:"stage",tenant:org,marker,sharedTestCorrespondent:true,exactIdTrial:true,procurementProvider:"GMAIL",sales:"sales@fixture.test",procurement:"proc@fixture.test",buyer:"person@fixture.test",supplier:"person@fixture.test",gmailLabel:"EXACT_RECEIPTS_ONLY",graphFolder:"EXACT_RECEIPTS_ONLY",graphUser:"EXACT_RECEIPTS_ONLY",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+3600000).toISOString()};
 vi.stubEnv("DATABASE_URL","postgres://fixture@127.0.0.1/argus_mailtrial_gmail_native");
 vi.stubEnv("AUTH_SECRET","fixture-only-local-cursor-1234567");vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(route));vi.stubEnv("ARGUS_CONTROLLED_MAIL_RECEIPTS",JSON.stringify({tenant:org,marker,receipts:[{lane:"PROCUREMENT",connection:"proc",mid}]}));
 const sales={id:"sales",organizationId:org,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:route.sales,configJson:"{}"},proc={id:"proc",organizationId:org,role:"PROCUREMENT",provider:"GMAIL",status:"CONNECTED",address:route.procurement,configJson:"{}"};
 m.rows.mockResolvedValue([sales,proc]);m.tenant.mockResolvedValue(org);m.token.mockResolvedValue("fixture-proc-only");m.persist.mockImplementation(async(input)=>{if(input.row.id==="proc")proc.configJson=JSON.stringify(input.config);return true;});
 m.issuedRows.mockResolvedValue([{enquiryId:"synthetic-e",subject:tag,providerMessageId:"opaque-native-gmail-send"}]);
 if(kind==="revoked")m.issuedRows.mockResolvedValueOnce([{enquiryId:"synthetic-e",subject:tag,providerMessageId:"opaque-native-gmail-send"}]).mockResolvedValue([]);
 const seen:string[]=[];vi.stubGlobal("fetch",vi.fn(async(v:any)=>{
  const u=new URL(v);expect(u.hostname).toBe("gmail.googleapis.com");seen.push(u.pathname+"?"+u.searchParams.toString());
  if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:route.procurement});
  if(u.pathname.endsWith("/messages")){expect(u.searchParams.get("q")).toBe("rfc822msgid:"+mid);expect(u.searchParams.get("labelIds")).toBe("INBOX");return Response.json({messages:[{id:"authorized"}]});}
  expect(u.pathname.endsWith("/messages/authorized")).toBe(true);
  const full=u.searchParams.get("format")==="full",thread=full&&kind==="changed-thread"?"other-thread":"issued-thread",subject=(kind==="wrong-role"?tag.replace("SUPPLIER","BUYER"):kind==="forwarded"?"Re: Fwd: "+tag:full&&kind==="changed-subject"?tag.replace("1".repeat(32),"2".repeat(32)):tag);
  return Response.json({id:"authorized",threadId:thread,internalDate:String(Date.now()-1500),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:Object.entries({From:route.supplier,To:route.procurement,"Message-ID":mid,Subject:subject,"In-Reply-To":full&&kind==="changed-parent"?"<different-parent@fixture.test>":"<outbound-rfq@fixture.test>"}).map(([name,value])=>({name,value})),body:{data:Buffer.from("Synthetic controlled offer").toString("base64url")}}});
 }));return {route,proc,seen};
}
beforeEach(()=>{vi.resetAllMocks();m.mutex.mockImplementation(async(_key,fn)=>({acquired:true,value:await fn()}));m.audit.mockResolvedValue(undefined);m.supplier.mockResolvedValue({handled:true,duplicate:false});});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
it("exact two-Gmail Procurement route rechecks issued thread on full fetch and never redelivers duplicate receipt",async()=>{
 const {proc,seen}=setup("valid");
 expect(await syncEmailIntake()).toMatchObject({ok:true,processed:1,failed:0});
 expect(m.token).toHaveBeenCalledTimes(1);expect(m.token).toHaveBeenCalledWith(expect.objectContaining({id:proc.id,role:"PROCUREMENT",provider:"GMAIL"}));
 expect(m.supplier).toHaveBeenCalledTimes(1);expect(m.supplier).toHaveBeenCalledWith(expect.objectContaining({provider:"GMAIL",mailboxRole:"PROCUREMENT",providerThreadId:"issued-thread",externalMessageId:mid}));
 expect(m.issuedRows).toHaveBeenCalledTimes(2);expect(m.issuedRows).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({organizationId:org,providerThreadId:"issued-thread",subject:{contains:ref},status:"SENT",mailboxRole:"PROCUREMENT"})}));
 expect(m.inbound).not.toHaveBeenCalled();expect(m.active).not.toHaveBeenCalled();
 const calls=seen.length;expect(await syncEmailIntake()).toMatchObject({ok:true,processed:0,failed:0});expect(seen).toHaveLength(calls);expect(m.supplier).toHaveBeenCalledTimes(1);
});
it.each(["changed-thread","changed-subject","changed-parent","forwarded","revoked","wrong-role"] as const)("fails before supplier intake for %s",async(kind)=>{
 const {seen}=setup(kind);expect(await syncEmailIntake()).toMatchObject({ok:true,processed:0,failed:0});
 expect(m.supplier).not.toHaveBeenCalled();expect(m.inbound).not.toHaveBeenCalled();expect(m.active).not.toHaveBeenCalled();
 if(kind==="wrong-role"||kind==="forwarded")expect(seen.some(x=>x.includes("format=full"))).toBe(false);
 else expect(seen.some(x=>x.includes("format=full"))).toBe(true);
});