import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveSourcingPolicy, getSourcingPolicy } from "../src/lib/unattended/policy";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { enqueueUnattendedMessage, dispatchPendingForEnquiry, retryFailedSafeMessage, reconcileUncertainSourcingMessage } from "../src/lib/unattended/planning";
import { configureRecordingTransport, getRecordedTransportMessages, getRecordingProviderReceipts, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { ingestInboundMessage, processInboundMessage } from "../src/lib/workflow/enquiry";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { formatSupplierRfq } from "../src/lib/unattended/supplierRfq";
import { runSourcingAcceptance, assertIsolatedTestEnvironment } from "./acceptance/argus-flow";
import { FIXTURE_NOW } from "./fixtures/argus-unattended";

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
    setSourcingClock(FIXTURE_NOW);
    configureRecordingTransport(mode === "record_fail_after_zero" ? { mode: "record", failAfter: 0 } : { mode });
    const policy = await saveSourcingPolicy({
      outreachEnabled: true,
      followUpEnabled: true,
      negotiationEnabled: true,
      customerQuotingEnabled: false,
      purchasingEnabled: false,
      resaleMode: false,
      maxItemsPerEnquiry: 50,
      maxNegotiationRounds: 1,
      paused: false,
    });
    if (suffix === "uncertain" || suffix === "fail") {
      const fixtureMailboxes = [
        {role:"SALES", provider:"GMAIL", address:"sales@native-rfq-fixture.test",
          grantedScopes:["https://www.googleapis.com/auth/gmail.send"]},
        {role:"PROCUREMENT", provider:"MICROSOFT365", address:"procurement@native-rfq-fixture.test",
          grantedScopes:["Mail.Send"]},
      ] as const;
      for (const {role,provider,address,grantedScopes} of fixtureMailboxes) {
        await saveMailboxConnection({role,provider,address,status:"CONNECTED",
          config:{accountEmail:address,sendingEnabled:true,grantedScopes:[...grantedScopes]},
          secrets:{ACCESS_TOKEN:"offline-fixture-" + role, EXPIRES_AT:String(Date.now()+600_000)}});
      }
    }
    const supplier = await db.supplier.create({
      data: { name: `Supplier ${suffix}`, email: `supplier-${suffix}-${runId}@example.test`, status: "ACTIVE", identityStatus: "VERIFIED" },
    });
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `ADV-${suffix}-${runId}`,
        channel: "MANUAL",
        rawText: "Adversarial test enquiry",
        currency: "AED",
        status: "READY",
      },
    });
    const description = "2 inch Class 600 wafer check valve API 594, ASTM A351 CF3M";
    const quantity = 4;
    const unit = "pcs";
    const item = await db.enquiryItem.create({
      data: {
        enquiryId: enquiry.id, lineNo: 1, description, quantity, unit,
        quantityToSource: quantity, reviewStatus: "CONFIRMED",
      },
    });
    const thread = await db.supplierThread.create({
      data: {
        enquiryId: enquiry.id,
        supplierId: supplier.id,
        supplierEmail: supplier.email!,
        status: "OPEN",
        token: `tok-${suffix}-${runId}`,
        correlationToken: randomUUID().replaceAll("-", "").slice(0, 24),
        lines: { create: { organizationId: org.id, enquiryItemId: item.id, lineNo: item.lineNo, requestedQty: quantity, unit } },
      },
    });
    const draft = formatSupplierRfq({
      supplierName: supplier.name, enquiryPublicRef: enquiry.publicRef, correlationToken: thread.correlationToken,
      amendment: false, lines: [{ lineNo: item.lineNo, description, quantity, unit }],
    });
    const enqueued = await enqueueUnattendedMessage({
      enquiryId: enquiry.id,
      threadId: thread.id,
      kind: "RFQ_INITIAL",
      round: 1,
      operationKey: `adv-${suffix}-${runId}:rfq`,
      recipient: supplier.email!,
      subject: draft.subject,
      body: draft.body,
      policyVersion: policy.version,
      decision: { test: true, rfqLineSnapshot: [{
        enquiryItemId: item.id, lineNo: item.lineNo, description, quantity, unit, toSource: quantity, fromStock: 0,
      }] },
    });
    return { org, enquiry, supplier, thread, policy, enqueued, runId };
  });
}

describe("Argus standing permissions, outbox safety and revocation", () => {
  it("creates a new policy with every consequential live permission disabled", async () => {
    const { org } = await newTenant("argus-defaults");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const policy = await saveSourcingPolicy({});
      expect(policy.outreachEnabled).toBe(false);
      expect(policy.followUpEnabled).toBe(false);
      expect(policy.negotiationEnabled).toBe(false);
      expect(policy.customerQuotingEnabled).toBe(false);
      expect(policy.purchasingEnabled).toBe(false);
      expect(policy.resaleMode).toBe(false);
    });
  });

  it("rechecks permission at send time and does not send after policy revocation", async () => {
    const seeded = await seedingMessage("revoke", "record");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      await saveSourcingPolicy({ outreachEnabled: false });
      const dispatched = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(dispatched.sent ?? 0).toBe(0);
      const message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: seeded.enqueued.message!.id } });
      expect(message.status).toBe("QUEUED");
      const outbound = await rawDb.outboundMessage.findFirstOrThrow({ where: { operationKey: `adv-revoke-${seeded.runId}:rfq` } });
      expect(outbound.status).toBe("PENDING");
      // Restoring permission lets the same queued row send exactly once.
      await saveSourcingPolicy({ outreachEnabled: true });
      const again = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(again.sent).toBe(1);
      const sent = await db.sourcingMessage.findUniqueOrThrow({ where: { id: seeded.enqueued.message!.id } });
      expect(sent.status).toBe("SENT");
    });
  });

  it("keeps FAILED_SAFE retryable and delivers once after the provider recovers", async () => {
    resetRecordedTransportMessages();
    const seeded = await seedingMessage("fail", "fail");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const source = () => db.sourcingMessage.findUniqueOrThrow({where:{id:seeded.enqueued.message!.id}});
      const failed = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(failed).toMatchObject({attempted:1,sent:0,failedSafe:1,uncertain:0});
      expect(getRecordedTransportMessages()).toMatchObject([
        {kind:"RFQ_INITIAL",mailboxRole:"PROCUREMENT",outcome:"FAILED_SAFE",providerMessageId:null},
      ]);
      expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual([]);
      expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      const message = await source();
      expect(message.status).toBe("FAILED_SAFE");
      await expect(retryFailedSafeMessage({messageId:message.id,actorLabel:"Offline fixture operator"})).resolves.toMatchObject({requeued:true});
      await saveSourcingPolicy({paused:true});
      configureRecordingTransport({mode:"record"});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id)).resolves.toMatchObject({attempted:0,sent:0});
      await expect(source()).resolves.toMatchObject({status:"QUEUED",providerMessageId:null});
      expect(getRecordedTransportMessages()).toHaveLength(1);
      await saveSourcingPolicy({paused:false});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id)).resolves.toMatchObject({attempted:1,sent:1});
      await expect(source()).resolves.toMatchObject({status:"SENT",providerMessageId:expect.stringMatching(/^rec-/)});
      expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(1);
      expect(getRecordingProviderReceipts("SALES")).toEqual([]);
      expect(getRecordedTransportMessages()).toHaveLength(2);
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
        operationKey:`adv-uncertain-${seeded.runId}:rfq`}});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id)).resolves.toMatchObject({attempted:1,sent:0,failedSafe:0,uncertain:1});
      await expect(source()).resolves.toMatchObject({status:"UNCERTAIN",providerMessageId:null});
      await expect(ledger()).resolves.toMatchObject({status:"UNKNOWN",attempts:1,providerMessageId:null,
        lastError:expect.stringMatching(/response loss after provider acceptance/i)});
      const attempts = getRecordedTransportMessages();
      expect(attempts).toMatchObject([
        {mailboxRole:"PROCUREMENT",from:"procurement@native-rfq-fixture.test",outcome:"UNKNOWN",providerMessageId:null},
      ]);

      // A healthy recording transport after recovery is not permission to resend.
      configureRecordingTransport({mode:"record"});
      await saveSourcingPolicy({paused:true});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id)).resolves.toMatchObject({attempted:0,sent:0});
      await saveSourcingPolicy({paused:false});
      const repeated = await Promise.all([dispatchPendingForEnquiry(seeded.enquiry.id),dispatchPendingForEnquiry(seeded.enquiry.id)]);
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
      expect(receipt).toMatchObject({attemptSequence:attempts[0].seq,from:"procurement@native-rfq-fixture.test",
        to:current.recipient,subject:current.subject,bodyDigest:createHash("sha256").update(current.body).digest("hex"),
        providerMessageId:expect.stringMatching(/^rec-/)});
      await expect(reconcileUncertainSourcingMessage({messageId:current.id,resolution:"CONFIRMED_SENT",
        actorLabel:"Offline fixture operator",note:"Matched independent synthetic receipt: "+receipt.providerMessageId})).resolves.toMatchObject({status:"SENT"});
      await expect(source()).resolves.toMatchObject({status:"SENT",providerMessageId:null});
      expect(JSON.parse((await source()).decisionJson).providerAcceptanceUnverified).toBe(true);
      await expect(ledger()).resolves.toMatchObject({status:"SENT",attempts:1,reconciledAt:expect.any(Date),providerMessageId:null});
      await expect(dispatchPendingForEnquiry(seeded.enquiry.id)).resolves.toMatchObject({attempted:0,sent:0});
      expect(getRecordedTransportMessages()).toEqual(attempts);
      expect(getRecordingProviderReceipts("PROCUREMENT")).toEqual(receipts);
    });
    expect(await rawDb.outboundMessage.findUniqueOrThrow({where:{id:old.id}})).toEqual(old);
  });

  it("keeps one outbound effect under concurrent dispatch of the same queued message", async () => {
    const seeded = await seedingMessage("concurrent", "record");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      const results = await Promise.all([
        dispatchPendingForEnquiry(seeded.enquiry.id),
        dispatchPendingForEnquiry(seeded.enquiry.id),
        dispatchPendingForEnquiry(seeded.enquiry.id),
      ]);
      const totalSent = results.reduce((sum, result) => sum + (result.sent ?? 0), 0);
      expect(totalSent).toBe(1);
      const ledger = await rawDb.outboundMessage.findMany({ where: { operationKey: `adv-concurrent-${seeded.runId}:rfq` } });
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

  it("keeps sourcing-only mode free of customer quotations and purchase orders", async () => {
    const summary = await runSourcingAcceptance({ historicalCheckpoint: "precutover-classified", logPrefix: "sourcing-only" });
    const resale = summary.resale as Record<string, unknown>;
    expect(resale.enabled).toBe(false);
    expect(resale.quotation).toBeUndefined();
    const orgId = summary.orgId;
    const quotes = await rawDb.customerQuotation.count({ where: { organizationId: orgId } });
    const pos = await rawDb.purchaseOrder.count({ where: { organizationId: orgId } });
    expect(quotes).toBe(0);
    expect(pos).toBe(0);
  }, 300_000);

  it("issues the customer quotation but creates no order or PO when purchasing authority is disabled", async () => {
    const summary = await runSourcingAcceptance({
      historicalCheckpoint: "precutover-classified",
      logPrefix: "no-purchasing",
      resale: true,
      purchasingEnabled: false,
    });
    const info = summary.resale as Record<string, any>;
    expect(info.quotation.status).toBe("SENT");
    expect(info.purchaseOrdersBeforeAcceptance).toBe(0);
    expect(info.acceptance.ok).toBe(true);
    expect(info.acceptanceProcessed[0].ok).toBe(false);
    expect(info.salesOrderCount).toBe(0);
    expect(info.purchaseOrderCount).toBe(0);
  }, 300_000);

  it("refuses to release or purchase a plan above the whole-order exposure cap", async () => {
    const summary = await runSourcingAcceptance({
      historicalCheckpoint: "precutover-classified",
      logPrefix: "exposure-cap",
      resale: true,
      maxEnquiryExposureAed: 50_000,
    });
    const info = summary.resale as Record<string, any>;
    expect(summary.plan?.status).toBe("CANDIDATE");
    expect(summary.plan?.standardTotal).toBe(78400);
    expect(summary.blockedReason ?? "").toContain("exceeds the configured maximum enquiry exposure");
    expect(info.quotation).toBeNull();
    expect(await rawDb.customerQuotation.count({ where: { organizationId: summary.orgId } })).toBe(0);
    expect(await rawDb.salesOrder.count({ where: { organizationId: summary.orgId } })).toBe(0);
    expect(await rawDb.purchaseOrder.count({ where: { organizationId: summary.orgId } })).toBe(0);
  }, 300_000);

  it("blocks a changed acceptance price without creating a sales order or POs", async () => {
    const summary = await runSourcingAcceptance({
      historicalCheckpoint: "precutover-classified",
      logPrefix: "changed-acceptance",
      resale: true,
      acceptanceOverrides: { priceDeltaOnFirst: -5 },
    });
    const info = summary.resale as Record<string, any>;
    expect(info.acceptance.ok).toBe(true);
    expect(info.acceptance.blocking).toBeGreaterThan(0);
    expect(info.acceptanceProcessed[0].ok).toBe(false);
    expect(info.salesOrderCount).toBe(0);
    expect(info.purchaseOrderCount).toBe(0);
  }, 300_000);
});

// Keep the helper import used for type checking in case future edits remove a test.
void getSourcingPolicy;
