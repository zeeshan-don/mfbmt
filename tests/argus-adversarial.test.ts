import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveSourcingPolicy, getSourcingPolicy, customerQuotingPermission, purchasingPermission } from "../src/lib/unattended/policy";
import { activePreliminaryPolicy, activeReminderPolicy, currentDurableOutreachGrant, durablePlanningScope, STANDING_OUTREACH_POLICY_KEY } from "../src/lib/procurement/durableOutreachGrant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { dispatchPendingForEnquiry, retryFailedSafeMessage, reconcileUncertainSourcingMessage } from "../src/lib/unattended/planning";
import { configureRecordingTransport, getRecordedTransportMessages, getRecordingProviderReceipts, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { ingestInboundMessage, processInboundMessage } from "../src/lib/workflow/enquiry";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import {nativeFrozenRfqFixture} from "./fixtures/nativeRfqDraft";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";


afterEach(() => {
  configureRecordingTransport(null);
  setSourcingClock(null);
});

async function newTenant(label: string) {
  assertIsolatedTestEnvironment();
  const runId = randomUUID().slice(0, 8);
  const org = await rawDb.organization.create({
    data: {
      slug: `${label}-${runId}`,
      name: `${label} ${runId}`,
      country: "AE",
      timezone: "Asia/Dubai",
      defaultCurrency: "AED",
      status: "ACTIVE",
    },
  });
  return { org, runId };
}

async function seedingMessage(suffix: string, mode: "record" | "fail" | "uncertain" | "record_fail_after_zero") {
  const { org, runId } = await newTenant(`argus-adv-${suffix}`);
  return runWithTenant({ organizationId: org.id, source: "test" }, async () => {
    const native=await nativeFrozenRfqFixture(org.id);
    const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:native.enquiryId}}),supplier=await db.supplier.findUniqueOrThrow({where:{id:native.vendorId}}),message=await db.sourcingMessage.findUniqueOrThrow({where:{id:native.messageId}});
    const policy=await db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org.id}});
    const thread=await db.supplierThread.findUniqueOrThrow({where:{id:message.threadId!}});
    configureRecordingTransport(mode === "record_fail_after_zero" ? {mode:"record",failAfter:0} : {mode});
    return {org,enquiry,supplier,thread,policy,enqueued:{message},runId,operationKey:message.operationKey,procurement:native.procurement,ownerId:native.ownerId};
  });
}

describe("Argus standing permissions, outbox safety and revocation", () => {
  it("defaults to eligible automation without a mailbox or owner outreach grant and keeps both commercial approvals", async () => {
    resetRecordedTransportMessages();
    const { org } = await newTenant("argus-defaults");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const policy = await saveSourcingPolicy({});
      expect(policy.outreachEnabled).toBe(true);
      expect(policy.followUpEnabled).toBe(true);
      expect(policy.negotiationEnabled).toBe(true);
      expect(policy.customerQuotingEnabled).toBe(false);
      expect(policy.purchasingEnabled).toBe(false);
      expect(policy.resaleMode).toBe(false);
      expect(policy.commercialWorkflow).toBe("OWNER_APPROVAL");
      expect(customerQuotingPermission(policy)).toMatchObject({allowed:false});
      expect(purchasingPermission(policy)).toMatchObject({allowed:false});
      // Default business-policy eligibility is not owner-authorized mail.
      // No live grant, mailbox, preliminary/follow-up authority, outbox or
      // commercial effect may be fabricated by these default flags.
      expect(await db.mailboxConnection.count({where:{organizationId:org.id}})).toBe(0);
      expect(await db.appSetting.count({where:{organizationId:org.id,key:STANDING_OUTREACH_POLICY_KEY}})).toBe(0);
      await expect(activePreliminaryPolicy(db,org.id)).resolves.toBeNull();
      await expect(activeReminderPolicy(db,org.id)).resolves.toBeNull();
      for(const kind of ["RFQ_INITIAL","NEGOTIATION","REMINDER"]){
        await expect(currentDurableOutreachGrant(db,org.id,"no-case",kind,"supplier@fixture.invalid","procurement@fixture.invalid")).resolves.toBeNull();
      }
      await expect(durablePlanningScope(db,org.id,"no-case","RFQ_INITIAL")).resolves.toBeNull();
      expect(await db.outboundMessage.count()).toBe(0);
      expect(await db.sourcingMessage.count()).toBe(0);
      expect(await db.customerQuotation.count()).toBe(0);
      expect(await db.purchaseOrder.count()).toBe(0);
      expect(getRecordedTransportMessages()).toEqual([]);
    });
  });

  it("rechecks permission at send time and does not send after policy revocation", async () => {
    resetRecordedTransportMessages();
    const seeded = await seedingMessage("revoke", "record");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const source = () => db.sourcingMessage.findUniqueOrThrow({where:{id:seeded.enqueued.message.id}});
      const ledger = () => rawDb.outboundMessage.findFirstOrThrow({where:{organizationId:seeded.org.id,operationKey:seeded.operationKey}});
      const initial = await source(), initialLedger = await ledger();
      const exact = {exactRfqMessageIds:[initial.id]};
      const assertUntouched = async () => {
        expect(await source()).toMatchObject({id:initial.id,operationKey:initial.operationKey,
          status:"QUEUED",providerMessageId:null,providerThreadId:null,sentAt:null,policyVersion:initial.policyVersion,
          recipient:initial.recipient,subject:initial.subject,body:initial.body,attachmentsJson:initial.attachmentsJson,
          outboundMessageId:initial.outboundMessageId});
        expect(await ledger()).toMatchObject({id:initialLedger.id,status:"PENDING",attempts:0,claimToken:null,
          providerMessageId:null,providerThreadId:null,sentAt:null,recipient:initialLedger.recipient,
          subject:initialLedger.subject,body:initialLedger.body});
        expect(getRecordedTransportMessages()).toEqual([]);
        expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual([]);
        expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      };
      const revoked = await saveSourcingPolicy({ outreachEnabled: false });
      expect(revoked.version).toBeGreaterThan(seeded.policy.version);
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:0,sent:0});
      await assertUntouched();
      // A low-level eligibility flag is not renewed authority for a frozen
      // recipient plan from an older policy epoch.
      const reenabled = await saveSourcingPolicy({ outreachEnabled: true });
      expect(reenabled.version).toBeGreaterThan(revoked.version);
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:0,sent:0});
      await assertUntouched();
    });
  });

  it("keeps FAILED_SAFE retryable and delivers once after the provider recovers", async () => {
    resetRecordedTransportMessages();
    const seeded = await seedingMessage("fail", "fail");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const source = () => db.sourcingMessage.findUniqueOrThrow({where:{id:seeded.enqueued.message.id}});
      const ledger = () => rawDb.outboundMessage.findFirstOrThrow({where:{organizationId:seeded.org.id,operationKey:seeded.operationKey}});
      const exact = {exactRfqMessageIds:[seeded.enqueued.message.id]};
      const failed = await dispatchPendingForEnquiry(seeded.enquiry.id,exact);
      expect(failed).toMatchObject({attempted:1,sent:0,failedSafe:1,uncertain:0});
      expect(getRecordedTransportMessages()).toMatchObject([
        {kind:"RFQ_INITIAL",mailboxRole:"PROCUREMENT",outcome:"FAILED_SAFE",providerMessageId:null},
      ]);
      expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual([]);
      expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      const message = await source();
      expect(message.status).toBe("FAILED_SAFE");
      await expect(ledger()).resolves.toMatchObject({status:"FAILED_SAFE",attempts:1,providerMessageId:null,sentAt:null});
      await expect(retryFailedSafeMessage({messageId:message.id,actorLabel:"Offline fixture operator",actorId:seeded.ownerId})).resolves.toMatchObject({requeued:true});
      await expect(ledger()).resolves.toMatchObject({status:"PENDING",attempts:1,providerMessageId:null});
      expect((await db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:seeded.org.id}})).version).toBe(seeded.policy.version);
      configureRecordingTransport({mode:"record"});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:1,sent:1});
      await expect(source()).resolves.toMatchObject({status:"SENT",providerMessageId:expect.stringMatching(/^rec-/),operationKey:seeded.operationKey});
      await expect(ledger()).resolves.toMatchObject({status:"SENT",attempts:2,providerMessageId:expect.stringMatching(/^rec-/)});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:0,sent:0});
      expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(1);
      expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      expect(getRecordedTransportMessages()).toHaveLength(2);
    });
  });

  it("retains a requeued definite failure without resending after pause and stale-policy reenable", async () => {
    resetRecordedTransportMessages();
    const seeded = await seedingMessage("stale-retry", "fail");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const source = () => db.sourcingMessage.findUniqueOrThrow({where:{id:seeded.enqueued.message.id}});
      const ledger = () => rawDb.outboundMessage.findFirstOrThrow({where:{organizationId:seeded.org.id,operationKey:seeded.operationKey}});
      const exact = {exactRfqMessageIds:[seeded.enqueued.message.id]};
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:1,sent:0,failedSafe:1,uncertain:0});
      const message = await source(), initialLedger = await ledger();
      expect(message).toMatchObject({status:"FAILED_SAFE",providerMessageId:null});
      expect(initialLedger).toMatchObject({status:"FAILED_SAFE",attempts:1,providerMessageId:null});
      await expect(retryFailedSafeMessage({messageId:message.id,actorLabel:"Offline fixture operator",actorId:seeded.ownerId})).resolves.toMatchObject({requeued:true});
      const attempts = getRecordedTransportMessages();
      expect(attempts).toMatchObject([{outcome:"FAILED_SAFE",providerMessageId:null}]);
      const assertHeld = async () => {
        await expect(dispatchPendingForEnquiry(seeded.enquiry.id,exact)).resolves.toMatchObject({attempted:0,sent:0});
        await expect(source()).resolves.toMatchObject({id:message.id,status:"QUEUED",operationKey:message.operationKey,
          providerMessageId:null,providerThreadId:null,sentAt:null,policyVersion:message.policyVersion,
          recipient:message.recipient,subject:message.subject,body:message.body,attachmentsJson:message.attachmentsJson});
        await expect(ledger()).resolves.toMatchObject({id:initialLedger.id,status:"PENDING",attempts:1,
          claimToken:null,providerMessageId:null,providerThreadId:null,sentAt:null});
        expect(getRecordedTransportMessages()).toEqual(attempts);
        expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual([]);
        expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      };
      const paused = await saveSourcingPolicy({paused:true});
      expect(paused.version).toBeGreaterThan(seeded.policy.version);
      configureRecordingTransport({mode:"record"});
      await assertHeld();
      const resumed = await saveSourcingPolicy({paused:false});
      expect(resumed.version).toBeGreaterThan(paused.version);
      await assertHeld();
    });
  });

  it("treats an accepted-by-provider crash as UNCERTAIN and never resends it automatically", async () => {
    resetRecordedTransportMessages();
    const seeded = await seedingMessage("uncertain", "record_fail_after_zero");
    const outsider = await newTenant("rfq-ack-loss-unrelated-backlog");
    const old = await rawDb.outboundMessage.create({data:{organizationId:outsider.org.id,
      operationKey:"old-rfq",kind:"RFQ_INITIAL",channel:"EMAIL",recipient:"old@native-rfq-fixture.test",
      subject:"Old RFQ not part of this run",body:"Old pending backlog",status:"PENDING",attempts:0}});
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const source = () => db.sourcingMessage.findUniqueOrThrow({where:{id:seeded.enqueued.message!.id}});
      const ledger = () => rawDb.outboundMessage.findFirstOrThrow({where:{organizationId:seeded.org.id,
        operationKey:seeded.operationKey}});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]})).resolves.toMatchObject({attempted:1,sent:0,failedSafe:0,uncertain:1});
      await expect(source()).resolves.toMatchObject({status:"UNCERTAIN",providerMessageId:null});
      await expect(ledger()).resolves.toMatchObject({status:"UNKNOWN",attempts:1,providerMessageId:null,
        lastError:expect.stringMatching(/response loss after provider acceptance/i)});
      const attempts = getRecordedTransportMessages();
      expect(attempts).toMatchObject([
        {mailboxRole:"PROCUREMENT",from:seeded.procurement,outcome:"UNKNOWN",providerMessageId:null},
      ]);

      // A healthy recording transport after recovery is not permission to resend.
      configureRecordingTransport({mode:"record"});
      await saveSourcingPolicy({paused:true});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]})).resolves.toMatchObject({attempted:0,sent:0});
      await saveSourcingPolicy({paused:false});
      const repeated = await Promise.all([dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]}),dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]})]);
      expect(repeated.every(x=>x.attempted===0&&x.sent===0)).toBe(true);
      await expect(ledger()).resolves.toMatchObject({status:"UNKNOWN",attempts:1});
      await expect(source()).resolves.toMatchObject({status:"UNCERTAIN",providerMessageId:null});

      // Use only the independent simulated Procurement receiver's receipt.
      // Never fabricate CONFIRMED_NOT_SENT for an accepted delivery.
      expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      const receipts = getRecordingProviderReceipts("PROCUREMENT");
      expect(receipts).toHaveLength(1);
      const [receipt] = receipts;
      const current = await source();
      expect(receipt).toMatchObject({attemptSequence:attempts[0].seq,from:seeded.procurement,
        to:current.recipient,subject:current.subject,bodyDigest:createHash("sha256").update(current.body).digest("hex"),
        providerMessageId:expect.stringMatching(/^rec-/)});
      await expect(reconcileUncertainSourcingMessage({messageId:current.id,resolution:"CONFIRMED_SENT",
        actorLabel:"Offline fixture operator",note:"Matched independent synthetic receipt: "+receipt.providerMessageId})).resolves.toMatchObject({status:"SENT"});
      await expect(source()).resolves.toMatchObject({status:"SENT",providerMessageId:null});
      expect(JSON.parse((await source()).decisionJson).providerAcceptanceUnverified).toBe(true);
      await expect(ledger()).resolves.toMatchObject({status:"SENT",attempts:1,reconciledAt:expect.any(Date),providerMessageId:null});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]})).resolves.toMatchObject({attempted:0,sent:0});
      expect(getRecordedTransportMessages()).toEqual(attempts);
      expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual(receipts);
    });
    expect(await rawDb.outboundMessage.findUniqueOrThrow({where:{id:old.id}})).toEqual(old);
  });

  it("keeps one outbound effect under concurrent dispatch of the same queued message", async () => {
    const seeded = await seedingMessage("concurrent", "record");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const results = await Promise.all([
        dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]}),
        dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]}),
        dispatchPendingForEnquiry(seeded.enquiry.id,{exactRfqMessageIds:[seeded.enqueued.message.id]}),
      ]);
      const totalSent = results.reduce((sum, result) => sum + (result.sent ?? 0), 0);
      expect(totalSent).toBe(1);
      const ledger = await rawDb.outboundMessage.findMany({ where: { operationKey: seeded.operationKey } });
      expect(ledger).toHaveLength(1);
      expect(ledger[0].status).toBe("SENT");
      const messages = await db.sourcingMessage.findMany({ where: { enquiryId: seeded.enquiry.id } });
      expect(messages).toHaveLength(1);
      expect(messages[0].status).toBe("SENT");
    });
  });
});

describe("Argus adversarial resale and policy limits", () => {
  it("holds newly received Sales mail without native reading authority instead of using the historical commercial fixture", async () => {
    const {org}=await newTenant("argus-current-no-native-consent");
    await runWithTenant({organizationId:org.id,source:"test"},async()=>{
      const sales="sales@current-native-held.test";
      await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",
        config:{accountEmail:sales,googleSubject:"current-held-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
        secrets:{ACCESS_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+600_000)}});
      const connection=await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}});
      const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"current-held-"+randomUUID(),from:"buyer@current-native-held.test",to:sales,subject:"Please quote",body:"M6 hex nuts - 10 pcs",nativeSalesOrigin:{connectionId:connection.id,address:sales,provider:"GMAIL"}});
      expect((await processInboundMessage(msg.messageId)).outcome).toBe("agent_policy_held");
      expect((await db.message.findUniqueOrThrow({where:{id:msg.messageId}})).enquiryId).toBeNull();
      expect(await db.enquiry.count()).toBe(0);expect(await db.enquiryItem.count()).toBe(0);
      expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
    });
  });

  

  

  

  
});

// Keep the helper import used for type checking in case future edits remove a test.
void getSourcingPolicy;
