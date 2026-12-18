import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { rawDb } from "@/lib/db";
import { runWithTenant } from "@/lib/tenant";
import { enquiryRfqSendAttention, enquirySupplierRecoveryAttention, latestOverviewJob } from "@/lib/enquiries/overview-send-attention";

it("reads only tenant-scoped recorded send outcomes and sanitized enquiry job context", async () => {
  const org = `overview-attention-${randomUUID()}`;
  await rawDb.organization.create({ data: { id: org, slug: org, name: "Overview attention fixture" } });
  try {
    const enquiry = await rawDb.enquiry.create({
      data: { organizationId: org, publicRef: "TEST-0003", channel: "MANUAL", rawText: "Fixture" },
    });
    const items = await Promise.all([1, 2, 3, 4, 10, 11].map((lineNo) => rawDb.enquiryItem.create({
      data: { organizationId: org, enquiryId: enquiry.id, lineNo, retiredAt: lineNo === 11 ? new Date(4_000) : null, description: `Test product ${lineNo}` },
    })));
    const thread = await rawDb.supplierThread.create({ data: {
      organizationId: org, enquiryId: enquiry.id, supplierId: "fixture-supplier",
      supplierEmail: "private@example.test", token: randomUUID(), correlationToken: randomUUID(),
    } });
    await rawDb.supplierThreadLine.createMany({ data: items.slice(0, 2).map((item) => ({
      organizationId: org, threadId: thread.id, enquiryItemId: item.id, lineNo: item.lineNo,
      requestedQty: 1, unit: "pcs", createdAt: new Date(1_000),
    })) });
    await rawDb.supplierThreadLine.create({ data: {
      organizationId: org, threadId: thread.id, enquiryItemId: items[2].id, lineNo: 3,
      requestedQty: 1, unit: "pcs", createdAt: new Date(3_000),
    } });
    // These thread lines are written after the first message, as in the
    // legacy amendment path that sends an initial RFQ to a new supplier.
    await rawDb.supplierThreadLine.createMany({ data: items.slice(3).map((item) => ({
      organizationId: org, threadId: thread.id, enquiryItemId: item.id, lineNo: item.lineNo,
      requestedQty: 1, unit: "pcs", createdAt: new Date(4_000),
    })) });
    const retry = await rawDb.outboundMessage.create({ data: {
      organizationId: org, operationKey: "retryable", kind: "SUPPLIER_RFQ", channel: "EMAIL",
      recipient: "private@example.test", body: "Private retry body", status: "FAILED_SAFE",
      attempts: 1, maxAttempts: 4, nextAttemptAt: new Date(Date.now() + 60_000),
    } });
    const quota = await Promise.all([
      "Daily Message/Recipient limit exceeded for private@example.test",
      "Delivery failure [SmtpSubmissionPermanent5XXException] RefuseQuota",
      "Stale RefuseQuota on a transport attempt with unconfirmed delivery",
    ].map((lastError, index) => rawDb.outboundMessage.create({ data: {
      organizationId: org, operationKey: "quota-" + index, kind: "SUPPLIER_RFQ", channel: "EMAIL",
      recipient: "private@example.test", body: "Private quota body", status: "FAILED_SAFE", lastError,
      attempts: 1, maxAttempts: 4, nextAttemptAt: new Date(Date.now() + 60_000),
    } })));
    await rawDb.sourcingMessage.createMany({ data: [{
      organizationId: org, enquiryId: enquiry.id, threadId: thread.id, kind: "RFQ_INITIAL", status: "SENT",
      operationKey: "initial", recipient: "private@example.test", body: "Not needed", createdAt: new Date(2_000),
      decisionJson: JSON.stringify({ permission: "automatic_within_policy", providerSimulated: false }),
    }, {
      organizationId: org, enquiryId: enquiry.id, threadId: thread.id, kind: "RFQ_AMENDMENT", status: "FAILED_SAFE",
      operationKey: "amendment", recipient: "private@example.test",
      error: "The procurement mailbox (private@example.test) is disconnected.",
      decisionJson: JSON.stringify({ addedLineNos: [3], providerDetail: "private raw payload" }),
    }, {
      organizationId: org, enquiryId: enquiry.id, threadId: thread.id, kind: "RFQ_AMENDMENT", status: "SENT",
      operationKey: "simulated", recipient: "private@example.test",
      decisionJson: JSON.stringify({ permission: "automatic_within_policy", providerSimulated: true, addedLineNos: [4] }),
    }, {
      organizationId: org, enquiryId: enquiry.id, kind: "RFQ_INITIAL", status: "UNCERTAIN",
      operationKey: "unlinked-older", recipient: "private@example.test",
    }, {
      organizationId: org, enquiryId: enquiry.id, kind: "RFQ_AMENDMENT", status: "FAILED_SAFE",
      operationKey: "retryable-amendment", recipient: "private@example.test", outboundMessageId: retry.id,
      decisionJson: JSON.stringify({ addedLineNos: [4] }),
    }, {
      organizationId: org, enquiryId: enquiry.id, kind: "CUSTOMER_QUOTE", status: "FAILED_SAFE",
      operationKey: "unrelated-customer", recipient: "customer@example.test",
    }] });
    await rawDb.sourcingMessage.createMany({ data: quota.map((outbound, index) => ({
      organizationId: org, enquiryId: enquiry.id, kind: index === 0 ? "RFQ_INITIAL" : "RFQ_AMENDMENT",
      threadId: index === 0 ? thread.id : null, createdAt: new Date(2_000),
      status: index === 2 ? "UNCERTAIN" : "FAILED_SAFE", outboundMessageId: outbound.id,
      operationKey: "quota-message-" + index, recipient: "private@example.test",
      decisionJson: JSON.stringify({ addedLineNos: index === 0 ? [4, 10, "3", 11] : [index + 1] }),
    })) });
    await rawDb.jobProgressEvent.create({ data: {
      organizationId: org, enquiryId: enquiry.id, state: "FAILED", message: "Private internal error",
      detailJson: JSON.stringify({ type: "EXTRACT_ENQUIRY", secret: "Never copied to the UI" }),
    } });
    await rawDb.sourcingCandidateEvidence.createMany({ data: [{
      organizationId: org, enquiryId: enquiry.id, enquiryItemId: items[3].id, source: "SEARCH", supplierName: "sourcing-governor",
      evidenceJson: JSON.stringify({ governor: true, status: "RECOVERY_SEARCH", recoveryOutcome: "NO_QUALIFIED_SUPPLIER", strategy: "private model strategy" }),
    }, {
      organizationId: org, enquiryId: enquiry.id, enquiryItemId: items[0].id, source: "SEARCH", supplierName: "ordinary-catalogue",
      evidenceJson: JSON.stringify({ governor: true, status: "RECOVERY_SEARCH", recoveryOutcome: "NO_QUALIFIED_SUPPLIER" }),
    }] });
    await runWithTenant({ organizationId: org, source: "test" }, async () => {
      const records = await enquiryRfqSendAttention(org, enquiry.id);
      const sorted = records.map(({ status, lineNumbers }) => ({ status, lineNumbers: lineNumbers.sort((a,b) => a-b) }))
        .sort((a,b) => a.status.localeCompare(b.status) || (a.lineNumbers[0] ?? 0) - (b.lineNumbers[0] ?? 0));
      expect(sorted).toEqual([
        { status: "AUTO_SENT", lineNumbers: [1, 2] },
        { status: "MAILBOX", lineNumbers: [3] },
        { status: "OUTLOOK_DAILY_QUOTA", lineNumbers: [2] },
        { status: "OUTLOOK_DAILY_QUOTA", lineNumbers: [4, 10] },
        { status: "RETRY_SCHEDULED", lineNumbers: [4] },
        { status: "UNCERTAIN", lineNumbers: [] },
        { status: "UNCERTAIN", lineNumbers: [3] },
      ]);
      expect(JSON.stringify(records)).not.toMatch(/private@example|raw payload|Not needed|RefuseQuota|Recipient limit exceeded/);
      expect(await enquirySupplierRecoveryAttention(org, enquiry.id)).toEqual([
        { lineNo: 4, status: "RECOVERY_SEARCH", outcome: "NO_QUALIFIED_SUPPLIER" },
      ]);
      expect(await latestOverviewJob(org, enquiry.id)).toEqual({ state: "FAILED", type: "EXTRACT_ENQUIRY" });
      expect(await enquiryRfqSendAttention("org_mfbmt", enquiry.id)).toEqual([]);
    });
  } finally {
    await rawDb.organization.delete({ where: { id: org } });
  }
}, 60_000);
