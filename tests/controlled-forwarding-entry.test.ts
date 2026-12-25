import {afterEach,beforeEach,expect,it,vi} from "vitest";
const h=vi.hoisted(()=>({auth:vi.fn(),ingest:vi.fn(),notify:vi.fn()}));
vi.mock("@/lib/integrations/forwarding",()=>({resolveForwardingOrganization:h.auth}));
vi.mock("@/lib/workflow/enquiry",()=>({ingestInboundMessage:h.ingest}));
vi.mock("@/lib/realtime",()=>({broadcastOrgRefresh:h.notify}));
vi.mock("@/lib/tenant",()=>({runWithTenant:(_org:unknown,work:()=>unknown)=>work()}));
import {POST} from "../src/app/api/webhooks/inbound-email/route";
const marker="cd".repeat(16),owner="person@fixture.test",tenant="business",r={mode:"exclude",tenant,marker,sales:"sales@fixture.test",procurement:"proc@fixture.test",buyer:owner,supplier:owner,sharedTestCorrespondent:true,exactIdTrial:true,gmailLabel:"EXACT_RECEIPTS_ONLY",graphFolder:"EXACT_RECEIPTS_ONLY",graphUser:"p",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+1800000).toISOString()};
const tag="[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:SUPPLIER]",mid="<argus."+marker+".supplier."+"4".repeat(32)+"@fixture.test>";
const call=(sub:string,id="<ordinary@fixture.test>",from=owner)=>POST(new Request("http://localhost/api/webhooks/inbound-email",{method:"POST",headers:{"content-type":"application/json","x-inbound-secret":"synthetic"},body:JSON.stringify({messageId:id,from,subject:sub,text:"Synthetic body.",attachments:[{filename:"control.txt",contentBase64:"YWJj"}]})}));
beforeEach(()=>{vi.resetAllMocks();vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(r));h.auth.mockResolvedValue({ok:true,organizationId:tenant});h.ingest.mockResolvedValue({duplicate:false,ignored:false,warnings:[]})});afterEach(()=>vi.unstubAllEnvs());
it("authenticated non-native forwarded copies cannot bypass trial exclusion, even if forwarding rewrote From",async()=>{
 for(const [s,id,from] of [[tag,"<ordinary@fixture.test>","forwarder@fixture.test"],["normal",mid,owner]]){expect(await(await call(s,id,from)).json()).toMatchObject({ignored:true});}
 expect(h.ingest).not.toHaveBeenCalled();expect(h.notify).not.toHaveBeenCalled();
});
it("preserves ordinary business forwards and cannot suppress another tenant",async()=>{
 expect(await(await call("normal")).json()).toMatchObject({ignored:false});expect(h.ingest.mock.calls[0][0]).toMatchObject({subject:"normal",from:owner,body:"Synthetic body.",attachments:[{filename:"control.txt",buffer:Buffer.from("abc")}]});
 h.auth.mockResolvedValue({ok:true,organizationId:"different"});expect(await(await call(tag)).json()).toMatchObject({ignored:false});expect(h.ingest).toHaveBeenCalledTimes(2);
});
it("authenticates before exclusions; receipt-only staging refuses *all* generic forwarded mail",async()=>{
 h.auth.mockResolvedValue({ok:false,error:"Not authorized",status:401});expect((await call(tag)).status).toBe(401);
 const st="argus-mailtrial-forward";h.auth.mockResolvedValue({ok:true,organizationId:st});vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify({...r,tenant:st,mode:"stage"}));vi.stubEnv("DATABASE_URL","postgres://fixture@127.0.0.1/argus_mailtrial_forward");expect(await(await call("normal")).json()).toMatchObject({ignored:true});expect(h.ingest).not.toHaveBeenCalled();
});