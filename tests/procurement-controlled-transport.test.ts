import {afterEach,expect,it,vi} from "vitest";
const ctx=vi.hoisted(()=>({role:vi.fn(),setting:vi.fn(),box:vi.fn(),send:vi.fn()}));
vi.mock("../src/lib/email/mailboxes",()=>({resolveSendMailbox:ctx.role}));
vi.mock("../src/lib/db",()=>({db:{appSetting:{findFirst:ctx.setting},mailboxConnection:{findFirst:ctx.box}}}));
vi.mock("../src/lib/email/send",()=>({sendEmail:ctx.send}));
import {deliverThroughTransport} from "../src/lib/unattended/transport";
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks()});
it.each(["RFQ_INITIAL","NEGOTIATION"])("sends only the precisely granted %s using the existing transport; recording and revocation cannot leak it",async(kind)=>{
 const from="proc@owner.test",to="quotes@fixture.test",grant={id:"grant-fixture-supplier",organizationId:"staging",enquiryId:"E-1",sender:from,recipients:[to],kinds:["RFQ_INITIAL","NEGOTIATION"],notBefore:new Date(Date.now()-60000).toISOString(),expires:new Date(Date.now()+60000).toISOString()};
 vi.stubEnv("NODE_ENV","development");vi.stubEnv("ARGUS_TRANSPORT","live");vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",JSON.stringify(grant));
 const flag={enabled:true,processor:"OPENAI_RESPONSES",allowNonbindingRfq:true,allowProcurementText:true,procurementMailbox:from,liveOutreachGrant:grant.id};
 ctx.role.mockResolvedValue({mode:"SPLIT",ok:true,role:"PROCUREMENT",address:from});ctx.setting.mockResolvedValue({value:JSON.stringify(flag)});ctx.box.mockResolvedValue({id:"fixture-mailbox"});ctx.send.mockResolvedValue({ok:true,providerIds:{messageId:"fixture-native-id"}});
 const input={kind,to,from,mailboxRole:"PROCUREMENT" as const,subject:"Nonbinding fixture",text:"Price and delivery only, not an order.",responsesGrant:{id:grant.id,org:"staging",enquiryId:"E-1",operation:"fixture-message"}};
 expect(await deliverThroughTransport(input)).toMatchObject({outcome:"SENT",simulated:false,providerMessageId:"fixture-native-id"});expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({to,expectedSplitSender:from,mailboxRole:"PROCUREMENT",controlledSupplierOperation:"fixture-message"}));
 expect(await deliverThroughTransport({...input,to:"other@fixture.test"})).toMatchObject({outcome:"FAILED_SAFE"});ctx.setting.mockResolvedValue({value:JSON.stringify({...flag,liveOutreachGrant:"revoked"})});expect(await deliverThroughTransport(input)).toMatchObject({outcome:"FAILED_SAFE"});
 vi.stubEnv("ARGUS_TRANSPORT","recording");expect(await deliverThroughTransport(input)).toMatchObject({outcome:"FAILED_SAFE"});expect(ctx.send).toHaveBeenCalledTimes(1);
});
