import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { processSourcingRound, runCompanySourcingTick } from "../src/lib/unattended/rounds";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
import { runUnattendedTick } from "../src/lib/unattended/orchestrator";
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";

const gate = vi.hoisted(() => ({ enabled:false, review:vi.fn() }));
vi.mock("../src/lib/ai/governor", async (original) => ({
  ...await original<typeof import("../src/lib/ai/governor")>(), governorEnabled:()=>gate.enabled,
}));
vi.mock("../src/lib/unattended/outboundGovernor", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/outboundGovernor")>(), verifyOutboundDraft:gate.review,
}));

const saveFailure = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/storage", async (original) => {
  const storage = await original<typeof import("../src/lib/storage")>();
  return {...storage,saveBuffer: async (...args:Parameters<typeof storage.saveBuffer>) => {
    await saveFailure();
    return storage.saveBuffer(...args);
  }};
});

const when = new Date("2026-12-21T06:00:00.000Z");
const created = new Date("2026-12-21T05:00:00.000Z");
afterEach(() => {
  vi.unstubAllGlobals();
  configureRecordingTransport(null);
  resetRecordedTransportMessages();
  setSourcingClock(null);
  saveFailure.mockReset();
  gate.enabled=false;
  gate.review.mockReset();
});

async function companyFixture(run:(input:{organizationId:string;enquiryId:string;supplierId:string;
  supplierEmail:string; makeRound:(key:string)=>Promise<{id:string}>})=>Promise<void>) {
  assertIsolatedTestEnvironment();
  vi.stubGlobal("fetch",vi.fn().mockRejectedValue(new Error("External fetch is forbidden in this synthetic company test")));
  setSourcingClock(when);
  saveFailure.mockResolvedValue(undefined);
  const org = await rawDb.organization.create({data:{slug:"rfq-recovery-"+randomUUID(),name:"Recovery Test",
    country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED",email:"procurement@example.test"}});
  const organizationId = org.id;
  await runWithTenant({organizationId,source:"test"},async()=>{
    await db.sourcingPolicy.create({data:{organizationId,outreachEnabled:true,sourcingMode:"COMPANY_ROUNDS",
      commercialWorkflow:"OWNER_APPROVAL",businessTimezone:"Asia/Dubai",roundTimesJson:'["10:00"]',
      businessDaysJson:"[1,2,3,4,5,6,7]",holidaysJson:"[]",batchAttachmentThreshold:1,maxLinesPerRound:12}});
    const makeRound = (roundKey:string)=>db.sourcingRound.create({data:{
      roundKey,organizationId,scheduledFor:when,cutoffAt:when,timezone:"Asia/Dubai",status:"OPEN",
    }});
    const supplierEmail="valves@example.test";
    const supplier=await db.supplier.create({data:{name:"Verified Valve Company",email:supplierEmail,status:"ACTIVE",identityStatus:"VERIFIED"}});
    const enquiry=await db.enquiry.create({data:{publicRef:"RECOVERY-1",channel:"EMAIL",rawText:"Please quote both selected valve lines",
      currency:"AED",status:"READY",createdAt:created}});
    for(const n of [1,2]){
      const spec="SS316 Ball Valve "+n+" inch PN16 Flanged";
      const item=await db.enquiryItem.create({data:{enquiryId:enquiry.id,lineNo:n,description:spec,category:"Valves",
        material:"SS316",size:n+" inch",pressureRating:"PN16",unit:"pcs",quantity:5,reviewStatus:"CONFIRMED",
        inventoryStatus:"NONE",quantityFromStock:0,quantityToSource:5,sourcingStatus:"NOT_STARTED"}});
      await db.sourcingCandidateEvidence.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,supplierId:supplier.id,
        supplierName:supplier.name,source:"INTERNAL_CATALOG",qualified:true,evidenceJson:JSON.stringify({capabilityText:spec})}});
      await db.sourcingDiscoveryLine.create({data:{enquiryId:enquiry.id,enquiryItemId:item.id,status:"DONE",completedAt:created,
        resultJson:JSON.stringify({action:"DISCOVER",stockQty:0,toSource:5,qualified:[{supplierId:supplier.id,supplierName:supplier.name,
          supplierEmail,vendorType:"APPROVED",score:.9,sources:["INTERNAL_CATALOG"],evidence:[]}]})}});
    }
    await run({organizationId,enquiryId:enquiry.id,supplierId:supplier.id,supplierEmail,makeRound});
  });
}

async function expectNoActivatedDemand() {
  expect(await db.sourcingBatch.count()).toBe(0);
  expect(await db.sourcingDemand.count({where:{status:"BATCHED"}})).toBe(0);
  expect(await db.sourcingBatchLineAllocation.count()).toBe(0);
  expect(await db.sourcingMessage.count()).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
  expect(getRecordedTransportMessages()).toHaveLength(0);
}

it("cannot strand new batch demand if attachment preparation or atomic enqueue fails", async () => {
  await companyFixture(async ({makeRound})=>{
    const workbook = await makeRound("workbook-fault");
    saveFailure.mockRejectedValueOnce(new Error("synthetic workbook storage failure"));
    await expect(processSourcingRound(workbook.id)).rejects.toThrow(/synthetic workbook storage failure/i);
    await expectNoActivatedDemand();
    const enqueue = await makeRound("enqueue-fault");
    await rawDb.$executeRaw`CREATE FUNCTION argus_test_company_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.kind = 'RFQ_INITIAL' THEN RAISE EXCEPTION 'synthetic company enqueue failure'; END IF; RETURN NEW; END $$`;
    await rawDb.$executeRaw`CREATE TRIGGER argus_test_company_enqueue BEFORE INSERT ON "SourcingMessage"
      FOR EACH ROW EXECUTE FUNCTION argus_test_company_enqueue()`;
    try {
      await expect(processSourcingRound(enqueue.id)).rejects.toThrow(/synthetic company enqueue failure/i);
      await expectNoActivatedDemand();
    } finally {
      await rawDb.$executeRaw`DROP TRIGGER argus_test_company_enqueue ON "SourcingMessage"`;
      await rawDb.$executeRaw`DROP FUNCTION argus_test_company_enqueue()`;
    }
    const recovery = await makeRound("clean-next-round");
    await expect(processSourcingRound(recovery.id)).resolves.toMatchObject({batches:{created:1,messagesQueued:1,dispatched:1}});
    expect(await db.sourcingDemand.count({where:{status:"BATCHED"}})).toBe(2);
    expect(getRecordedTransportMessages()).toHaveLength(1);
  });
},60000);

it("dispatches only the exact due retry after a terminal round and does not retry while paused", async () => {
  await companyFixture(async ({makeRound})=>{
    configureRecordingTransport({mode:"fail"});
    const round=await makeRound("terminal-due");
    await expect(processSourcingRound(round.id)).resolves.toMatchObject({status:"DISPATCHED"});
    const outgoing=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL"}});
    expect(outgoing.status).toBe("FAILED_SAFE");
    await db.outboundMessage.update({where:{id:outgoing.outboundMessageId!},data:{nextAttemptAt:new Date(0)}});
    await db.sourcingPolicy.updateMany({data:{pausedAt:when}});
    configureRecordingTransport({mode:"record"});
    const paused=await runCompanySourcingTick();
    expect(paused.dispatchSweep).toMatchObject({attempted:0,sent:0});
    expect(getRecordedTransportMessages()).toHaveLength(1);
    await db.sourcingPolicy.updateMany({data:{pausedAt:null,sourcingMode:"LEGACY_ENQUIRY"}});
    // The old per-enquiry dispatch entry is not a workaround for company policy.
    await expect(dispatchPendingForEnquiry(outgoing.enquiryId)).resolves.toMatchObject({attempted:0,sent:0});
    expect(getRecordedTransportMessages()).toHaveLength(1);
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"COMPANY_ROUNDS"}});
    const resumed=await runCompanySourcingTick({discoverLimit:0});
    expect(resumed.dispatchSweep).toMatchObject({attempted:1,sent:1});
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:outgoing.id}})).resolves.toMatchObject({status:"SENT"});
    await runCompanySourcingTick({discoverLimit:0});
    expect(getRecordedTransportMessages()).toHaveLength(2);
    expect(await db.outboundMessage.count()).toBe(1);
  });
},60000);

it("recovers an expired attempt and exposes an unlinked legacy draft once while paused, without emailing", async () => {
  await companyFixture(async ({organizationId,enquiryId,supplierId,supplierEmail,makeRound})=>{
    configureRecordingTransport({mode:"fail"});
    const round=await makeRound("terminal-lease");
    await processSourcingRound(round.id);
    const outgoing=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL"}});
    await db.sourcingMessage.update({where:{id:outgoing.id},data:{status:"SENDING"}});
    await db.outboundMessage.update({where:{id:outgoing.outboundMessageId!},data:{
      status:"SENDING",claimToken:"lost-worker",leaseExpiresAt:new Date(0),
    }});
    const originalAllocation=await db.sourcingBatchLineAllocation.findFirstOrThrow();
    const legacy=await db.sourcingBatch.create({data:{
      organizationId,roundId:round.id,supplierId,supplierName:"Frozen supplier",supplierEmail,
      correlationToken:randomUUID(),operationKey:"legacy-orphan-1",status:"DRAFT",lineCount:1,
    }});
    const line=await db.sourcingBatchLine.create({data:{organizationId,batchId:legacy.id,lineNo:1,
      lineRef:"OLD-1",canonicalKey:"old-test",description:"Old test valve",quantity:5,unit:"pcs"}});
    await db.sourcingBatchLineAllocation.create({data:{organizationId,batchLineId:line.id,
      demandId:originalAllocation.demandId,enquiryId,enquiryItemId:originalAllocation.enquiryItemId,quantity:5,unit:"pcs"}});
    await db.sourcingPolicy.updateMany({data:{pausedAt:when}});
    const paused=await runCompanySourcingTick();
    expect(paused.dispatchSweep).toMatchObject({attempted:0,sent:0,uncertain:1,heldUnlinkedDrafts:1});
    const replay=await runCompanySourcingTick();
    expect(replay.dispatchSweep).toMatchObject({attempted:0,sent:0,uncertain:0,heldUnlinkedDrafts:0});
    expect(await db.sourcingEvent.count({where:{type:"batch.initial_draft_hold"}})).toBe(1);
    expect(await db.sourcingBatch.findFirstOrThrow({where:{id:legacy.id}})).toMatchObject({status:"DRAFT"});
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:outgoing.id}})).resolves.toMatchObject({status:"UNCERTAIN"});
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:outgoing.outboundMessageId!}})).resolves.toMatchObject({status:"UNKNOWN"});
    expect(await enquiryRfqSendAttention(organizationId,enquiryId)).toContainEqual({
      status:"INITIAL_DRAFT_UNLINKED",lineNumbers:[expect.any(Number)],
    });
    expect(await enquiryRfqSendAttention("foreign-test-tenant",enquiryId)).toEqual([]);
    expect(getRecordedTransportMessages()).toHaveLength(1);
    expect(await db.outboundMessage.count()).toBe(1);
  });
},60000);

it("the scheduled legacy-mode tick repairs old company claims without dispatching or changing modes", async () => {
  await companyFixture(async ({makeRound,enquiryId})=>{
    configureRecordingTransport({mode:"fail"});
    const round=await makeRound("scheduled-mode-switch");
    await expect(processSourcingRound(round.id)).resolves.toMatchObject({status:"DISPATCHED"});
    const outgoing=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL"}});
    await db.sourcingMessage.update({where:{id:outgoing.id},data:{status:"SENDING"}});
    await db.outboundMessage.update({where:{id:outgoing.outboundMessageId!},data:{
      status:"SENDING",claimToken:"old-company-worker",leaseExpiresAt:new Date(0),
    }});
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY",pausedAt:when}});
    const policyBefore=await db.sourcingPolicy.findFirstOrThrow();
    const scheduled=await runUnattendedTick();
    expect(scheduled.companyRound).toBeUndefined();
    expect(scheduled.companyRecovery).toMatchObject({attempted:0,sent:0,uncertain:1});
    expect(scheduled.summaries.map((entry)=>entry.enquiryId)).toContain(enquiryId);
    expect(await db.sourcingPolicy.findFirstOrThrow()).toEqual(policyBefore);
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:outgoing.id}})).resolves.toMatchObject({status:"UNCERTAIN"});
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:outgoing.outboundMessageId!}})).resolves.toMatchObject({status:"UNKNOWN"});
    const replay=await runUnattendedTick();
    expect(replay.companyRecovery).toBeUndefined();
    expect(getRecordedTransportMessages()).toHaveLength(1);
    expect(await db.outboundMessage.count()).toBe(1);
  });
},60000);

it.each(["pause","mode","disable"] as const)("does not claim or send if company policy changes during Governor: %s", async (change) => {
  await companyFixture(async ({makeRound})=>{
    configureRecordingTransport({mode:"fail"});
    const round=await makeRound("slow-governor-"+change);
    await processSourcingRound(round.id);
    const outgoing=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL"}});
    expect(outgoing.status).toBe("FAILED_SAFE");
    const ledger=()=>db.outboundMessage.findFirstOrThrow({where:{id:outgoing.outboundMessageId!}});
    await db.outboundMessage.update({where:{id:outgoing.outboundMessageId!},data:{nextAttemptAt:new Date(0)}});
    configureRecordingTransport({mode:"record"});

    let entered!:()=>void, release!: (result:{ok:true})=>void;
    const enteredReview=new Promise<void>((resolve)=>{entered=resolve;});
    const reply=new Promise<{ok:true}>((resolve)=>{release=resolve;});
    gate.enabled=true;
    gate.review.mockImplementationOnce(()=>{entered();return reply;});
    const inFlight=dispatchPendingForEnquiry(outgoing.enquiryId,{batchId:outgoing.batchId!,exactRfqMessageIds:[outgoing.id]});
    await Promise.race([enteredReview,inFlight.then(()=>{throw new Error("Governor was not consulted for the synthetic draft");})]);
    try {
      await db.sourcingPolicy.updateMany({data:change==="pause" ? {pausedAt:when} :
        change==="mode" ? {sourcingMode:"LEGACY_ENQUIRY"} : {outreachEnabled:false}});
    } finally {
      release({ok:true});
    }
    await expect(inFlight).resolves.toMatchObject({attempted:0,sent:0});
    expect(gate.review).toHaveBeenCalledTimes(1);
    await expect(ledger()).resolves.toMatchObject({status:"FAILED_SAFE",attempts:1,claimToken:null});
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:outgoing.id}})).resolves.toMatchObject({
      status:"FAILED_SAFE",body:outgoing.body,recipient:outgoing.recipient,
    });
    expect(getRecordedTransportMessages()).toHaveLength(1);
    expect(await db.outboundMessage.count()).toBe(1);
  });
},60000);
