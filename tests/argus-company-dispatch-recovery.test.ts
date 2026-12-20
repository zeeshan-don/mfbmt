import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { processSourcingRound, runCompanySourcingTick } from "../src/lib/unattended/rounds";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { dispatchPendingForEnquiry, freezeOutreachPlan, reconcileUncertainSourcingMessage } from "../src/lib/unattended/planning";
import { claimLinkedRfqDispatch } from "../src/lib/unattended/rfqDispatchLedger";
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

it.each(["active lease", "expired lease", "durable acceptance"] as const)(
  "legacy sends only the independent line after a company-mode switch: %s", async (prior) => {
    await companyFixture(async ({organizationId,enquiryId,supplierId,supplierEmail,makeRound})=>{
      configureRecordingTransport({mode:"fail"});
      const round=await makeRound("switch-active-"+prior.replaceAll(" ","-"));
      await processSourcingRound(round.id);
      const company=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL",batchId:{not:null}}});
      expect(company).toMatchObject({status:"FAILED_SAFE",threadId:null});
      await db.sourcingMessage.update({where:{id:company.id},data:{status:"SENDING"}});
      const accepted=prior==="durable acceptance";
      await db.outboundMessage.update({where:{id:company.outboundMessageId!},data:accepted ? {
        status:"SENT",providerMessageId:"old-mock-acceptance",sentAt:when,
      } : {
        status:"SENDING",claimToken:"old-company-worker",leaseExpiresAt:prior==="active lease" ? new Date(Date.now()+90_000) : new Date(0),
      }});
      // Model a batch whose primary message points at a different same-tenant enquiry.
      // The company allocation, not SourcingMessage.enquiryId, is the binding.
      const opposite=await db.enquiry.create({data:{publicRef:"OTHER-SYNTHETIC",channel:"EMAIL",rawText:"Other fixture",
        currency:"AED",status:"READY",createdAt:created}});
      await db.sourcingMessage.update({where:{id:company.id},data:{enquiryId:opposite.id}});
      if (accepted) {
        const changed=await db.enquiryItem.findFirstOrThrow({where:{enquiryId,lineNo:2}});
        await db.enquiryItem.update({where:{id:changed.id},data:{quantity:9,quantityToSource:9}});
      }
      const untouched=await db.enquiryItem.create({data:{enquiryId,lineNo:3,description:"SS316 Ball Valve 3 inch PN16 Flanged",
        category:"Valves",material:"SS316",size:"3 inch",pressureRating:"PN16",unit:"pcs",quantity:5,reviewStatus:"CONFIRMED",
        inventoryStatus:"NONE",quantityFromStock:0,quantityToSource:5,sourcingStatus:"NOT_STARTED"}});
      await db.sourcingCandidateEvidence.create({data:{enquiryId,enquiryItemId:untouched.id,supplierId,
        supplierName:"Verified Valve Company",source:"MANUAL_EVIDENCE",qualified:true,
        evidenceJson:JSON.stringify({capabilityText:untouched.description})}});
      await db.sourcingDiscoveryLine.create({data:{enquiryId,enquiryItemId:untouched.id,status:"DONE",completedAt:created,
        resultJson:JSON.stringify({action:"DISCOVER",stockQty:0,toSource:5,qualified:[{supplierId,supplierName:"Verified Valve Company",
          supplierEmail,vendorType:"APPROVED",score:.9,sources:["MANUAL_EVIDENCE"],evidence:[]}]})}});
      await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY",pausedAt:null}});
      configureRecordingTransport({mode:"record"});
      const first=await runUnattendedTick();
      expect(first.summaries.find(row=>row.enquiryId===enquiryId)?.blockedReason)
        .toMatch(accepted ? /already included.*uncovered balance/i : /unconfirmed send/i);
      const direct=await db.sourcingMessage.findFirstOrThrow({where:{organizationId,enquiryId,batchId:null,kind:"RFQ_INITIAL"}});
      expect(direct.status).toBe("SENT");
      const sentLines=await db.supplierThreadLine.findMany({where:{threadId:direct.threadId!},select:{lineNo:true}});
      expect(sentLines).toEqual([{lineNo:3}]);
      expect(getRecordedTransportMessages()).toHaveLength(2);
      expect(getRecordedTransportMessages()[1].text).toContain("3 inch");
      expect(getRecordedTransportMessages()[1].text).not.toMatch(/[12] inch/);
      expect(await db.sourcingMessage.findFirstOrThrow({where:{id:company.id}})).toMatchObject({
        status:accepted ? "SENT" : prior==="active lease" ? "SENDING" : "UNCERTAIN",
      });
      expect(await db.outboundMessage.findFirstOrThrow({where:{id:company.outboundMessageId!}})).toMatchObject({
        status:accepted ? "SENT" : prior==="active lease" ? "SENDING" : "UNKNOWN",attempts:1,
      });
      await runUnattendedTick();
      expect(getRecordedTransportMessages()).toHaveLength(2);
      expect(await db.outboundMessage.count({where:{kind:"SUPPLIER_RFQ"}})).toBe(2);
    });
  },60000,
);

it("a prequeued legacy grouped draft cannot claim company-held lines after returning to legacy", async () => {
  await companyFixture(async ({enquiryId,makeRound})=>{
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY"}});
    await expect(freezeOutreachPlan(enquiryId)).resolves.toMatchObject({createdMessages:1});
    const earlier=await db.sourcingMessage.findFirstOrThrow({where:{batchId:null,kind:"RFQ_INITIAL"}});
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"COMPANY_ROUNDS"}});
    configureRecordingTransport({mode:"fail"});
    const round=await makeRound("prequeued-legacy");
    await processSourcingRound(round.id);
    const company=await db.sourcingMessage.findFirstOrThrow({where:{batchId:{not:null},kind:"RFQ_INITIAL"}});
    await db.sourcingMessage.update({where:{id:company.id},data:{status:"UNCERTAIN"}});
    await db.outboundMessage.update({where:{id:company.outboundMessageId!},data:{status:"UNKNOWN"}});
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY",pausedAt:null}});
    configureRecordingTransport({mode:"record"});
    await expect(dispatchPendingForEnquiry(enquiryId,{exactRfqMessageIds:[earlier.id]})).resolves.toMatchObject({attempted:0,sent:0});
    expect(getRecordedTransportMessages()).toHaveLength(1);
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:earlier.outboundMessageId!}})).resolves.toMatchObject({
      status:"PENDING",attempts:0,claimToken:null,
    });
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:company.outboundMessageId!}})).resolves.toMatchObject({
      status:"UNKNOWN",attempts:1,
    });
  });
},60000);
it("a company safe retry does not duplicate an accepted legacy RFQ after switching back", async () => {
  await companyFixture(async ({organizationId,enquiryId,makeRound})=>{
    configureRecordingTransport({mode:"fail"});
    await processSourcingRound((await makeRound("company-before-switch-back")).id);
    const company = await db.sourcingMessage.findFirstOrThrow({where:{batchId:{not:null},kind:"RFQ_INITIAL"}});
    expect(company.status).toBe("FAILED_SAFE");
    await db.outboundMessage.update({where:{id:company.outboundMessageId!},data:{nextAttemptAt:new Date(0)}});
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY",pausedAt:null}});
    await expect(freezeOutreachPlan(enquiryId)).resolves.toMatchObject({createdMessages:1});
    const direct = await db.sourcingMessage.findFirstOrThrow({where:{batchId:null,kind:"RFQ_INITIAL"}});
    configureRecordingTransport({mode:"record"});
    await expect(dispatchPendingForEnquiry(enquiryId,{exactRfqMessageIds:[direct.id]})).resolves.toMatchObject({attempted:1,sent:1});
    expect(getRecordedTransportMessages()).toHaveLength(2);

    await db.sourcingPolicy.updateMany({data:{sourcingMode:"COMPANY_ROUNDS",pausedAt:null}});
    const switchedBack = await runCompanySourcingTick({discoverLimit:0});
    expect(switchedBack.dispatchSweep).toMatchObject({attempted:0,sent:0});
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:company.id}})).resolves.toMatchObject({
      status:"FAILED_SAFE",error:expect.stringMatching(/earlier|accepted per-enquiry/i),
    });
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:company.outboundMessageId!}})).resolves.toMatchObject({
      status:"FAILED_SAFE",attempts:1,claimToken:null,
    });
    expect(await enquiryRfqSendAttention(organizationId,enquiryId)).toContainEqual({
      status:"EARLIER_LEGACY_RFQ_ACCEPTED",lineNumbers:expect.arrayContaining([1,2]),
    });
    await runCompanySourcingTick({discoverLimit:0});
    expect(getRecordedTransportMessages()).toHaveLength(2);
    expect(await db.outboundMessage.count({where:{kind:"SUPPLIER_RFQ"}})).toBe(2);
  });
},60000);

it("a newly queued company RFQ waits for an in-flight legacy permit and proceeds only after confirmed not sent", async () => {
  await companyFixture(async ({organizationId,enquiryId,makeRound})=>{
    await db.sourcingPolicy.updateMany({data:{sourcingMode:"LEGACY_ENQUIRY",pausedAt:null}});
    await expect(freezeOutreachPlan(enquiryId)).resolves.toMatchObject({createdMessages:1});
    const direct = await db.sourcingMessage.findFirstOrThrow({where:{batchId:null,kind:"RFQ_INITIAL"}});
    await expect(claimLinkedRfqDispatch(direct)).resolves.toEqual(expect.any(String));
    expect(getRecordedTransportMessages()).toHaveLength(0);

    await db.sourcingPolicy.updateMany({data:{sourcingMode:"COMPANY_ROUNDS",pausedAt:null}});
    configureRecordingTransport({mode:"record"});
    await processSourcingRound((await makeRound("legacy-old-permit")).id);
    const company = await db.sourcingMessage.findFirstOrThrow({where:{batchId:{not:null},kind:"RFQ_INITIAL"}});
    expect(company).toMatchObject({status:"QUEUED",error:expect.stringMatching(/unconfirmed send/i)});
    await expect(db.outboundMessage.findFirstOrThrow({where:{id:company.outboundMessageId!}})).resolves.toMatchObject({
      status:"PENDING",attempts:0,claimToken:null,
    });
    expect(await enquiryRfqSendAttention(organizationId,enquiryId)).toContainEqual({
      status:"EARLIER_LEGACY_RFQ_UNCERTAIN",lineNumbers:expect.arrayContaining([1,2]),
    });
    expect(getRecordedTransportMessages()).toHaveLength(0);

    await db.outboundMessage.update({where:{id:direct.outboundMessageId!},data:{leaseExpiresAt:new Date(0)}});
    await expect(dispatchPendingForEnquiry(enquiryId,{exactRfqMessageIds:[direct.id]})).resolves.toMatchObject({attempted:0,uncertain:1});
    await expect(runCompanySourcingTick({discoverLimit:0})).resolves.toMatchObject({dispatchSweep:{attempted:0,sent:0}});
    expect(getRecordedTransportMessages()).toHaveLength(0);
    await expect(reconcileUncertainSourcingMessage({messageId:direct.id,resolution:"CONFIRMED_NOT_SENT",actorLabel:"Synthetic operator"}))
      .resolves.toMatchObject({status:"CANCELLED"});
    await expect(runCompanySourcingTick({discoverLimit:0})).resolves.toMatchObject({dispatchSweep:{attempted:1,sent:1}});
    await expect(db.sourcingMessage.findFirstOrThrow({where:{id:company.id}})).resolves.toMatchObject({
      status:"SENT",error:null,
    });
    await runCompanySourcingTick({discoverLimit:0});
    expect(getRecordedTransportMessages()).toHaveLength(1);
  });
},60000);

it.each(["LEGACY_ENQUIRY", "COMPANY_ROUNDS"] as const)(
  "keeps exact current buyer quote obligations in %s and refuses a stale permit",
  async mode => {
    await companyFixture(async ({ organizationId, enquiryId, makeRound }) => {
      const body = "Please quote on ex-works terms.\nAdditionally, please provide datasheets, packaging details and gross weight.";
      const conversation = await db.conversation.create({ data: { organizationId, channel: "EMAIL" } });
      const source = await db.message.create({ data: {
        organizationId, conversationId: conversation.id, enquiryId, channel: "EMAIL", direction: "INBOUND",
        externalMessageId: randomUUID(), fromAddress: "buyer@example.invalid", subject: "Trade fixture", body,
        bodyRetained: true, rawMeta: JSON.stringify({ authoredRfqTermsVersion: 1 }),
      } });
      await db.enquiry.update({ where: { id: enquiryId }, data: { channel: "EMAIL", rawText: body, deliveryLocation: "Unproved destination" } });
      await db.sourcingPolicy.updateMany({ data: { sourcingMode: mode, pausedAt: null } });
      // All external fetches are blocked by companyFixture. The company
      // path uses a recording-only failed attempt to leave a durable draft.
      configureRecordingTransport({ mode: "fail" });
      if (mode === "COMPANY_ROUNDS") {
        await processSourcingRound((await makeRound("buyer-terms")).id);
      } else {
        expect((await freezeOutreachPlan(enquiryId)).createdMessages).toBe(1);
      }
      const draft = await db.sourcingMessage.findFirstOrThrow({ where: { enquiryId, kind: "RFQ_INITIAL" } });
      const html = JSON.parse(draft.decisionJson).html;
      for (const value of [draft.body, html]) {
        expect(value).toMatch(/EXW \(Ex Works\).*named collection point/);
        expect(value).toMatch(/Manufacturer datasheets/);
        expect(value).toMatch(/Packaging details/);
        expect(value).toMatch(/Gross weight/);
        expect(value).not.toMatch(/Unproved destination|Delivery destination|delivered unit price/);
      }
      const ledgerBefore = await db.outboundMessage.findUniqueOrThrow({ where: { id: draft.outboundMessageId! } });
      if (ledgerBefore.status === "FAILED_SAFE") {
        await db.outboundMessage.update({ where: { id: ledgerBefore.id }, data: { nextAttemptAt: new Date(0) } });
      }
      const beforeRecordings = getRecordedTransportMessages().length;
      await db.message.update({ where: { id: source.id }, data: { bodyRetained: false } });
      expect(await claimLinkedRfqDispatch(draft)).toBeNull();
      await expect(dispatchPendingForEnquiry(enquiryId, { exactRfqMessageIds: [draft.id] }))
        .resolves.toMatchObject({ attempted: 0, sent: 0 });
      expect(await db.outboundMessage.findUniqueOrThrow({ where: { id: ledgerBefore.id } }))
        .toMatchObject({ attempts: ledgerBefore.attempts, claimToken: null });
      expect(getRecordedTransportMessages()).toHaveLength(beforeRecordings);
    });
  }, 60000,
);
