import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { extractEnquiry } from "../src/lib/ai/extract";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { claimJob, completeJob, enqueueJob } from "../src/lib/workflow/jobs";
import { processJob, runNextJob } from "../src/lib/workflow/process";
import { beginEmailExtraction } from "../src/lib/workflow/emailExtractionStatus";

vi.mock("../src/lib/ai/extract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ai/extract")>();
  return { ...actual, extractEnquiry: vi.fn(actual.extractEnquiry) };
});
const fallback = await vi.importActual<typeof import("../src/lib/ai/extract")>("../src/lib/ai/extract");
const scope = { organizationId: "org_mfbmt", types: ["EXTRACT_ENQUIRY"] as const };
const readyBody = "Please quote the following items.\nManufacturer\nPart number\nDescription\nQty\n\nAcme Works\nAX-2024-B\nBlue interconnect module\n4 EA";
const heldBody = "Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n40\nPCS\nM8 washer\n4\nThanks";

const legacyBody = "Please quote 4 pcs M12 x 50 hex bolts DIN 933 A2-70.";

async function accept(body: string) {
  const from = randomUUID() + "@example.invalid";
  await db.contact.create({ data: { email: from, kind: "CUSTOMER" } });
  const { messageId } = await ingestInboundMessage({
    channel: "EMAIL", externalMessageId: randomUUID(), from, subject: "Request for quotation", body,
  });
  // The worker-status tests start at an existing pre-cutover legacy extraction job.
  const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression(scope.organizationId,messageId,"previously-classified");
  expect(enquiryId).toBeTruthy();
  const job = await db.backgroundJob.findFirstOrThrow({
    where: { idempotencyKey: "extract:" + enquiryId },
  });
  expect(await state(messageId)).toBe("PROCESSING");
  return { messageId, enquiryId: enquiryId!, jobId: job.id };
}

async function state(id: string) {
  return (await db.message.findUniqueOrThrow({ where: { id } })).processingStatus;
}

afterEach(() => {
  vi.mocked(extractEnquiry).mockReset();
  vi.mocked(extractEnquiry).mockImplementation(fallback.extractEnquiry);
});

describe("inbound email status follows the real extraction worker", () => {
  it("settles a proved extraction as processed", async () => {
    const mail = await accept(readyBody);
    expect(await runNextJob("proved-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("PROCESSED");
    expect(await db.enquiry.findUniqueOrThrow({ where: { id: mail.enquiryId } })).toMatchObject({
      status: "READY", requiresReview: false,
    });
  });

  it("settles a held extraction explicitly as needing review", async () => {
    const mail = await accept(heldBody);
    expect(await runNextJob("held-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
    expect(await db.enquiry.findUniqueOrThrow({ where: { id: mail.enquiryId } })).toMatchObject({
      status: "NEEDS_REVIEW", requiresReview: true,
    });
  });

  it("does not clear a pre-existing explicit message review when the extraction itself succeeds", async () => {
    const mail = await accept(readyBody);
    await db.message.update({ where: { id: mail.messageId }, data: { processingStatus: "NEEDS_REVIEW" } });
    expect(await runNextJob("review-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
  });

  it("does not settle a thrown transient failure, but lets the retry settle", async () => {
    const mail = await accept(legacyBody);
    vi.mocked(extractEnquiry).mockRejectedValueOnce(new Error("503 temporarily unavailable"));
    expect(await runNextJob("first-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "retry" });
    expect(await state(mail.messageId)).toBe("PROCESSING");
    await db.backgroundJob.update({ where: { id: mail.jobId }, data: { runAfter: new Date(0) } });
    expect(await runNextJob("retry-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
  });

  it("keeps a transient AI fallback processing when the worker schedules another extraction", async () => {
    const mail = await accept(legacyBody);
    vi.mocked(extractEnquiry).mockImplementationOnce(async (...args) => ({
      ...await fallback.extractEnquiry(...args), aiError: "503 temporarily unavailable", aiFailureKind: "server_error",
    }));
    expect(await runNextJob("ai-fallback", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("PROCESSING");
    const retry = await db.backgroundJob.findFirstOrThrow({ where: {
      status: "QUEUED", idempotencyKey: { startsWith: "reextract:" + mail.enquiryId + ":" },
    } });
    expect(retry.type).toBe("EXTRACT_ENQUIRY");
    await db.backgroundJob.update({ where: { id: retry.id }, data: { runAfter: new Date(0) } });
    expect(await runNextJob("fallback-retry", scope)).toMatchObject({ jobId: retry.id, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
  });

  it("cannot settle an attempt whose lease was lost while reading", async () => {
    const mail = await accept(legacyBody);
    vi.mocked(extractEnquiry).mockImplementationOnce(async (...args) => {
      await db.backgroundJob.update({ where: { id: mail.jobId },
        data: { lockedBy: "replacement-worker", attempts: { increment: 1 } } });
      return fallback.extractEnquiry(...args);
    });
    expect(await runNextJob("expired-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "lost" });
    expect(await state(mail.messageId)).toBe("PROCESSING");
    expect(await processJob(mail.jobId, "replacement-worker")).toMatchObject({ ok: true });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
    expect(await completeJob(mail.jobId, "replacement-worker")).toBe(true);
  });

  it("does not settle over a newer independent job that began reading the same message", async () => {
    const mail = await accept(legacyBody);
    let newerId = "";
    vi.mocked(extractEnquiry).mockImplementationOnce(async (...args) => {
      const newer = await enqueueJob({ type: "EXTRACT_ENQUIRY", payload: { enquiryId: mail.enquiryId },
        idempotencyKey: "concurrent:" + mail.enquiryId });
      newerId = newer.id;
      const claimed = await claimJob("newer-reader", scope);
      expect(claimed?.id).toBe(newerId);
      const newerJob = await db.backgroundJob.findUniqueOrThrow({ where: { id: newerId } });
      expect(await beginEmailExtraction({ jobId: newerId, organizationId: scope.organizationId,
        enquiryId: mail.enquiryId, workerId: "newer-reader", attempt: newerJob.attempts })).not.toBeNull();
      return fallback.extractEnquiry(...args);
    });
    expect(await runNextJob("older-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("PROCESSING");
    expect(await processJob(newerId, "newer-reader")).toMatchObject({ ok: true });
    expect(await state(mail.messageId)).toBe("NEEDS_REVIEW");
    expect(await completeJob(newerId, "newer-reader")).toBe(true);
  });

  it("does not settle a mismatched source message or another tenant's record", async () => {
    const mail = await accept(legacyBody);
    const foreign = await runWithTenant({ organizationId: "org_ogs", source: "job" }, () => accept(readyBody));
    vi.mocked(extractEnquiry).mockImplementationOnce(async (...args) => {
      await db.message.update({ where: { id: mail.messageId }, data: { direction: "OUTBOUND" } });
      return fallback.extractEnquiry(...args);
    });
    expect(await runNextJob("bound-reader", scope)).toMatchObject({ jobId: mail.jobId, outcome: "completed" });
    expect(await state(mail.messageId)).toBe("PROCESSING");
    expect(await runWithTenant({ organizationId: "org_ogs", source: "job" }, () => state(foreign.messageId))).toBe("PROCESSING");
  });
});
