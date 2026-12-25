import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {createHash} from "node:crypto";
import type {Prisma,PrismaClient} from "@prisma/client";
import type {PlanPayload} from "../src/lib/unattended/planning";
import {currentOutreachGrant,outreachPlanningAllowed} from "../src/lib/procurement/outreachGrant";
import {claimDurableOutreachSend,issueDurableOutreachGrant,standingOutreachPolicySchema,STANDING_OUTREACH_POLICY_KEY,renewDurableNegotiationGrant} from "../src/lib/procurement/durableOutreachGrant";
const h=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const v="1".repeat(64),org="fixture-org",enquiryId="case",sender="proc@fixture.invalid",recipient="supplier@fixture.invalid",sid="supplier",lineId="line",sourceId="source";
const source=vi.hoisted(()=>vi.fn());
vi.mock("../src/lib/procurement/responsesAgent",()=>({caseRequestSource:source}));
const now=new Date("2027-01-01T12:00:00Z");
const policy={enabled:true,generation:"5826384d-19d4-410a-9d8f-4d896c81b33f",mailboxConnectionId:"mailbox",mailboxAddress:sender,kinds:["RFQ_INITIAL","NEGOTIATION"],maxRecipientsPerEnquiry:1,maxSendsPerEnquiry:2,maxSendsPerDay:2,issuedAt:new Date(+now-1000).toISOString(),expiresAt:new Date(+now+7*86400000).toISOString(),approvedBy:"owner"};
const plan:PlanPayload={version:1,policyVersion:3,createdAt:now.toISOString(),freezeAt:null,suppliers:[{supplierId:sid,supplierName:"Fixture Company",supplierEmail:recipient,vendorType:"APPROVED",sources:["INTERNAL_CATALOG"],lines:[{enquiryItemId:lineId,lineNo:1}]}],lines:[{enquiryItemId:lineId,lineNo:1,description:"Washer",quantity:12,unit:"PCS",fromStock:0,toSource:12,supplierIds:[sid]}],uncovered:[],unprocessed:[],capBound:false,duplicateContactGroups:[]};
function fixture(){
 const settings=new Map<string,string>(),put=(k:string,val:unknown)=>settings.set(k,JSON.stringify(val));
 put(STANDING_OUTREACH_POLICY_KEY,policy);
 put("procurement.agent.v1",{enabled:true,processor:"OPENAI_RESPONSES",allowNonbindingRfq:true,allowProcurementText:true,procurementMailbox:sender,agentFirst:{enabled:true,maxCalls:12,maxUsd:1}});
 put("procurement.case.v2:"+enquiryId,{version:v});
 const choice={lines:[{lineId,choices:[{candidateId:h([org,enquiryId,v,lineId,sid]),evidenceId:"ev"}]}]};
 put("procurement.case.shortlist.v1:"+h([org,enquiryId,v]),{sourceVersion:v,choice,decisionDigest:h([org,enquiryId,v,choice])});
 const evidence={id:"ev",createdAt:now,source:"INTERNAL_CATALOG",evidenceJson:"{}"};
 const tx={
  appSetting:{findFirst:vi.fn(async({where}:{where:{organizationId:string;key:string}})=>where.organizationId===org&&settings.has(where.key)?{value:settings.get(where.key)}:null),
   create:vi.fn(async({data}:{data:{organizationId:string;key:string;value:string}})=>{if(settings.has(data.key))throw Error("duplicate");settings.set(data.key,data.value);return data}),
   upsert:vi.fn(async({create}:{create:{key:string;value:string}})=>{settings.set(create.key,create.value);return create})},
  mailboxConnection:{findFirst:vi.fn(async()=>({id:"mailbox"}))},
  user:{findFirst:vi.fn(async()=>({id:"owner"}))},
  sourcingPolicy:{findFirst:vi.fn(async()=>({commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,pausedAt:null,sourcingMode:"LEGACY_ENQUIRY",version:3,followUpEnabled:true,negotiationEnabled:true}))},
  // Real dispatch now rereads the tenant inventory mode and all frozen line
  // rows, even for an ordinary physical-stock grant. Mock the same exact
  // scope rather than permitting a stale sourcing-first mode transition.
  organization:{findUnique:vi.fn(async({where}:{where:{id:string}})=>where.id===org?{inventoryMode:"STOCK_FIRST"}:null)},
  enquiryItem:{findMany:vi.fn(async({where}:{where:{organizationId:string;enquiryId:string;id:{in:string[]}}})=>where.organizationId===org&&where.enquiryId===enquiryId&&where.id.in.includes(lineId)?[{id:lineId,quantity:12,unit:"PCS",extractedJson:JSON.stringify({quantityText:"12",unitText:"PCS"}),matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:v,coverage:{status:"CONFIRMED_SHORT",toSource:12,checkedAt:now.toISOString()}})}]:[])},
  enquiry:{findFirst:vi.fn(async()=>({responseDeadline:null}))},
  backgroundJob:{findFirst:vi.fn(async()=>({id:"job"}))},
  supplier:{findFirst:vi.fn(async()=>({name:"Fixture Company",email:recipient,contacts:[],identityStatus:"VERIFIED"}))},
  excludedContact:{findFirst:vi.fn(async()=>null)},
  sourcingCandidateEvidence:{findFirst:vi.fn(async()=>evidence)},
  sourcingOutreachPlan:{findFirst:vi.fn(async()=>({planJson:JSON.stringify(plan)}))},
  sourcingMessage:{findFirst:vi.fn()},
  supplierThread:{findFirst:vi.fn(async()=>({id:"thread",lines:[{enquiryItemId:lineId}],firstSentAt:now,providerMessageId:"native-id",providerThreadId:"native-thread"}))},
  $queryRaw:vi.fn(async()=>[{key:STANDING_OUTREACH_POLICY_KEY}]),
 };
 const c=tx as unknown as Prisma.TransactionClient;
 const db={$transaction:async(fn:(x:Prisma.TransactionClient)=>Promise<boolean>)=>fn(c)} as unknown as Pick<PrismaClient,"$transaction">;
 const a={organizationId:org,enquiryId,jobId:"job",workerId:"worker",attempt:1,sourceId,sourceVersion:v,planDigest:h(plan),plan,senderAddress:sender};
 return {tx,c,db,a,settings,put,evidence};
}
beforeEach(()=>{
 vi.useFakeTimers();vi.setSystemTime(now);vi.stubEnv("NODE_ENV","production");vi.stubEnv("ARGUS_TRANSPORT","live");vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");
 delete process.env.ARGUS_RESPONSES_OUTREACH_GRANT;delete process.env.ARGUS_CONTROLLED_MAIL_ROUTE;
 source.mockResolvedValue({version:v,data:{sourceId,allowNonbindingRfq:true,triage:"DEMAND"}});
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();vi.clearAllMocks()});
it("requires active owner consent; planning scope is never a send grant",async()=>{
 const f=fixture();expect(await outreachPlanningAllowed(f.c,org,enquiryId,"RFQ_INITIAL")).toBe("standing:"+policy.generation);
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 f.put(STANDING_OUTREACH_POLICY_KEY,{...policy,enabled:false});expect(await outreachPlanningAllowed(f.c,org,enquiryId,"RFQ_INITIAL")).toBeNull();
 f.put(STANDING_OUTREACH_POLICY_KEY,policy);f.tx.user.findFirst.mockResolvedValueOnce(null as never);expect(await outreachPlanningAllowed(f.c,org,enquiryId,"RFQ_INITIAL")).toBeNull();
 expect(standingOutreachPolicySchema.safeParse({...policy,maxSendsPerDay:1}).success).toBe(false);
});
it("pins exact shortlist and source, lease, recipient, mailbox and bounded expiry",async()=>{
 const f=fixture(),id=await issueDurableOutreachGrant(f.c,f.a);
 expect(id).toMatch(/^durable:/);expect(await issueDurableOutreachGrant(f.c,f.a)).toBe(id);
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBe(id);
 f.tx.organization.findUnique.mockResolvedValueOnce({inventoryMode:"SOURCING_FIRST"});expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL","other@fixture.invalid",sender)).toBeNull();
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,"other@fixture.invalid")).toBeNull();
 f.evidence.evidenceJson='{"changed":true}';expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 f.evidence.evidenceJson="{}";source.mockResolvedValueOnce({version:"2".repeat(64),data:null});expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 vi.setSystemTime(new Date(+now+86400000));expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
});
it("rejects stale owner generation, unknown selected evidence, malformed explicit trial, and cross-tenant",async()=>{
 const f=fixture(),id=await issueDurableOutreachGrant(f.c,f.a);expect(id).toBeTruthy();
 expect(await currentOutreachGrant(f.c,"other",enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 f.put(STANDING_OUTREACH_POLICY_KEY,{...policy,generation:"3ff4d1a4-f820-4b4a-995a-765d6ca4a98e"});expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 f.put(STANDING_OUTREACH_POLICY_KEY,policy);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT","invalid");expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 vi.stubEnv("ARGUS_TRANSPORT","recording");expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL")).toBe("recording");
});
it("atomically claims exact SENDING message once and counts every attempted provider operation",async()=>{
 const f=fixture(),id=await issueDurableOutreachGrant(f.c,f.a);
 f.tx.sourcingMessage.findFirst.mockResolvedValue({id:"op",threadId:"thread",decisionJson:JSON.stringify({responsesOutreachGrant:id})});
 const a={org,enquiryId,grantId:id,kind:"RFQ_INITIAL",recipient,sender,operation:"op"};
 expect(await claimDurableOutreachSend(f.db,a)).toBe(true);
 expect(await claimDurableOutreachSend(f.db,a)).toBe(false);
 expect(await claimDurableOutreachSend(f.db,{...a,operation:"op2"})).toBe(true);
 expect(await claimDurableOutreachSend(f.db,{...a,operation:"op3"})).toBe(false);
});
it("renewed negotiation-only grant never extends the old initial grant",async()=>{
 const f=fixture(),id=await issueDurableOutreachGrant(f.c,f.a);
 vi.setSystemTime(new Date(+now+25*3600000));
 f.tx.sourcingMessage.findFirst.mockImplementation(async({where})=>{
  if(where.kind==="RFQ_INITIAL")return {id:"rfq",sentAt:now,providerMessageId:"native-id",providerThreadId:"native-thread",decisionJson:JSON.stringify({responsesOutreachGrant:id,providerSimulated:false})};
  if(where.kind==="PROCUREMENT_AGENT_REPLY")return {receivedAt:new Date(+now+24*3600000),decisionJson:JSON.stringify({requestId:"rfq"})};
  return null;
 });
 const renewed=await renewDurableNegotiationGrant(f.c,{org,enquiryId,threadId:"thread",requestId:"rfq",eventId:"reply",jobId:"job",workerId:"worker",attempt:1,recipient,senderAddress:sender});
 expect(renewed).toMatch(/^durable:/);expect(renewed).not.toBe(id);
 expect(await currentOutreachGrant(f.c,org,enquiryId,"NEGOTIATION",recipient,sender)).toBe(renewed);
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
});

it("retains the original exact grant across later freeze retries without extending expiry",async()=>{
 const f=fixture(),id=await issueDurableOutreachGrant(f.c,f.a);
 const grantKey=[...f.settings.keys()].find(k=>k.startsWith("procurement.verified-outreach.case.v1:"))!;
 const first=f.settings.get(grantKey);
 vi.setSystemTime(new Date(+now+3600000));
 expect(await issueDurableOutreachGrant(f.c,f.a)).toBe(id);
 expect(f.settings.get(grantKey)).toBe(first);
 expect(f.tx.appSetting.create).toHaveBeenCalledTimes(1);
 await expect(issueDurableOutreachGrant(f.c,{...f.a,planDigest:"2".repeat(64)})).rejects.toThrow("DURABLE_OUTREACH_ALREADY_PINNED");
 f.put(grantKey,{...JSON.parse(first!),expires:new Date(+now+48*3600000).toISOString()});
 await expect(issueDurableOutreachGrant(f.c,f.a)).rejects.toThrow("DURABLE_OUTREACH_ALREADY_PINNED");
 expect(await currentOutreachGrant(f.c,org,enquiryId,"RFQ_INITIAL",recipient,sender)).toBeNull();
 f.settings.set(grantKey,first!);vi.setSystemTime(new Date(+now+86400000));
 await expect(issueDurableOutreachGrant(f.c,f.a)).rejects.toThrow("DURABLE_OUTREACH_ALREADY_PINNED");
 expect(f.tx.appSetting.create).toHaveBeenCalledTimes(1);
});
