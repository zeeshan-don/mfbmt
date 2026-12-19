import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveSourcingPolicy, getSourcingPolicy } from "../src/lib/unattended/policy";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { enqueueUnattendedMessage, dispatchPendingForEnquiry, retryFailedSafeMessage, reconcileUncertainSourcingMessage } from "../src/lib/unattended/planning";
import { configureRecordingTransport } from "../src/lib/unattended/transport";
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
    const seeded = await seedingMessage("fail", "fail");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      await dispatchPendingForEnquiry(seeded.enquiry.id);
      let message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: seeded.enqueued.message!.id } });
      expect(message.status).toBe("FAILED_SAFE");
      const replay = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(replay.sent).toBe(0);
      configureRecordingTransport({ mode: "record" });
      const retried = await retryFailedSafeMessage({ messageId: message.id, actorLabel: "test" });
      expect(retried.requeued).toBe(true);
      const sent = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(sent.sent).toBe(1);
      message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: message.id } });
      expect(message.status).toBe("SENT");
    });
  });

  it("treats an accepted-by-provider crash as UNCERTAIN and never resends it automatically", async () => {
    const seeded = await seedingMessage("uncertain", "record_fail_after_zero");
    await runWithTenant({ organizationId: seeded.org.id, source: "test" }, async () => {
      await dispatchPendingForEnquiry(seeded.enquiry.id);
      let message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: seeded.enqueued.message!.id } });
      expect(message.status).toBe("UNCERTAIN");
      const second = await dispatchPendingForEnquiry(seeded.enquiry.id);
      expect(second.sent).toBe(0);
      expect(second.uncertain).toBeGreaterThanOrEqual(0);
      message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: message.id } });
      expect(message.status).toBe("UNCERTAIN");
      let outbound = await rawDb.outboundMessage.findFirstOrThrow({ where: { operationKey: `adv-uncertain-${seeded.runId}:rfq` } });
      expect(outbound.status).toBe("UNKNOWN");
      await reconcileUncertainSourcingMessage({
        messageId: message.id,
        resolution: "CONFIRMED_NOT_SENT",
        actorLabel: "owner",
      });
      message = await db.sourcingMessage.findUniqueOrThrow({ where: { id: message.id } });
      expect(message.status).toBe("CANCELLED");
      outbound = await rawDb.outboundMessage.findFirstOrThrow({ where: { id: outbound.id } });
      expect(outbound.status).toBe("CANCELLED");
    });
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
  it("keeps sourcing-only mode free of customer quotations and purchase orders", async () => {
    const summary = await runSourcingAcceptance({ logPrefix: "sourcing-only" });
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
