import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { POST as inboundEmailPost } from "../src/app/api/webhooks/inbound-email/route";

const RUN = randomUUID().slice(0, 8);
const SECRET = "test-inbound-secret";

let db: any;
let rawDb: any;
let runWithTenant: any;
const enquiryIds: string[] = [];

function inbound(messageId: string, from = "pilot-buyer@example.com") {
  return new Request("http://localhost:3000/api/webhooks/inbound-email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-inbound-secret": SECRET,
      "x-organization-slug": "mfbmt",
    },
    body: JSON.stringify({
      messageId,
      from,
      fromName: "Pilot Buyer",
      subject: `Purchase request ${RUN}`,
      text: "Please source 5 ball valves 2 inch SS316.",
      threadId: `mail-thread-${RUN}`,
    }),
  });
}

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.message.deleteMany({ where: { externalMessageId: { contains: RUN } } });
    await db.backgroundJob.deleteMany({ where: { idempotencyKey: { contains: RUN } } });
    await db.enquiry.deleteMany({ where: { id: { in: enquiryIds } } });
    await db.commercialFinding.deleteMany({ where: { rule: { contains: RUN } } });
    await db.decisionPackage.deleteMany({ where: { snapshotJson: { contains: RUN } } });
  });
  await rawDb.outboundMessage.deleteMany({ where: { operationKey: { contains: RUN } } });
  await rawDb.$disconnect();
});

describe("interruption recovery", () => {
  it("retries a failed follow-up job without duplicating it", async () => {
    const idempotencyKey = `procurement-review:${RUN}:failed`;
    const created = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const { enqueueJob } = await import("../src/lib/workflow/jobs");
      return enqueueJob({
        type: "REVIEW_PROCUREMENT" as any,
        payload: { enquiryId: `enquiry-${RUN}` },
        idempotencyKey,
      });
    });
    expect(created.created).toBe(true);

    // A replay of the same work must not create a second job.
    const replay = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const { enqueueJob } = await import("../src/lib/workflow/jobs");
      return enqueueJob({
        type: "REVIEW_PROCUREMENT" as any,
        payload: { enquiryId: `enquiry-${RUN}` },
        idempotencyKey,
      });
    });
    expect(replay.id).toBe(created.id);
    expect(replay.created).toBe(false);

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      await db.backgroundJob.update({
        where: { id: created.id },
        data: { status: "FAILED", attempts: 2, lastError: "The price-check worker stopped." },
      });
    });

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const { retryJob } = await import("../src/lib/workflow/jobs");
      await retryJob(created.id, "Demo Owner");
    });

    const job = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
      db.backgroundJob.findUnique({ where: { id: created.id } }),
    );
    expect(job?.status).toBe("QUEUED");
    expect(job?.attempts).toBe(0);
    expect(job?.lastError).toBeNull();
    expect(job?.progress).toContain("Retried by Demo Owner");

    const jobs = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
      db.backgroundJob.count({ where: { idempotencyKey } }),
    );
    expect(jobs).toBe(1);

    await expect(
      runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
        const { retryJob } = await import("../src/lib/workflow/jobs");
        await retryJob(created.id, "Demo Owner");
      }),
    ).rejects.toThrow(/Only a failed job can be retried/);
  });

  it("records the owner-facing retry wording for a failed price check", async () => {
    const { ownerJobStatusText } = await import("../src/lib/outbound/statusText");
    expect(
      ownerJobStatusText({
        status: "FAILED",
        type: "REVIEW_PROCUREMENT",
        attempts: 1,
        maxAttempts: 4,
      }),
    ).toBe("I am retrying the price check.");
    expect(
      ownerJobStatusText({
        status: "FAILED",
        type: "REVIEW_PROCUREMENT",
        attempts: 4,
        maxAttempts: 4,
      }),
    ).toBe("The price check stopped. Check the reason, then retry it.");
  });

  it("deduplicates a replayed mailbox event through the inbound endpoint", async () => {
    const messageId = `interrupt-inbound-${RUN}`;
    const first = await inboundEmailPost(inbound(messageId));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.ok).toBe(true);
    expect(firstBody.duplicate).toBe(false);

    const second = await inboundEmailPost(inbound(messageId));
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.duplicate).toBe(true);

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const messages = await db.message.count({ where: { externalMessageId: messageId } });
      expect(messages).toBe(1);
      const message = await db.message.findFirst({ where: { externalMessageId: messageId } });
      if (message?.enquiryId) enquiryIds.push(message.enquiryId);
    });
  });

  it("treats an uncertain supplier send as unsafe to repeat and keeps one message row", async () => {
    const { sendOutboundOnce, reconcileOutbound } = await import("../src/lib/outbound/messages");
    const { ownerOutboundStatusText } = await import("../src/lib/outbound/statusText");
    const operationKey = `interrupt-supplier-send-${RUN}`;
    const message = {
      operationKey,
      kind: "SUPPLIER_RFQ",
      channel: "EMAIL",
      recipient: `supplier-${RUN}@example.com`,
      subject: "Supplier request",
      body: "Please quote.",
    };

    let providerCalls = 0;
    const first = await sendOutboundOnce(message, async () => {
      providerCalls += 1;
      return { outcome: "UNKNOWN", error: "gateway timeout" };
    });
    expect(first.status).toBe("UNCERTAIN");
    expect(providerCalls).toBe(1);

    const row = await rawDb.outboundMessage.findFirst({ where: { operationKey } });
    expect(row?.status).toBe("UNKNOWN");
    expect(ownerOutboundStatusText(row?.status ?? "")).toBe(
      "Delivery needs checking before I can send again.",
    );

    // A retry must not reach the provider while the outcome is unknown.
    const blocked = await sendOutboundOnce(message, async () => {
      providerCalls += 1;
      return { outcome: "SENT", providerMessageId: "provider-2" };
    });
    expect(blocked.status).toBe("UNCERTAIN");
    expect(providerCalls).toBe(1);

    const rows = await rawDb.outboundMessage.count({ where: { operationKey } });
    expect(rows).toBe(1);

    // A human records that the provider did not accept the message. Only then
    // may the existing send path retry it.
    const reconciled = await reconcileOutbound({
      id: row!.id,
      resolution: "NOT_SENT",
      note: "Provider log shows no message id.",
      actorLabel: "Demo Owner",
    });
    expect(reconciled.ok).toBe(true);

    const retried = await sendOutboundOnce(message, async () => {
      providerCalls += 1;
      return { outcome: "SENT", providerMessageId: "provider-3" };
    });
    expect(retried.status).toBe("SENT");
    expect(providerCalls).toBe(2);
    expect(await rawDb.outboundMessage.count({ where: { operationKey } })).toBe(1);
  });
});
