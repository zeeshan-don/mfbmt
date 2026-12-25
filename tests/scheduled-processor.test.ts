import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// QStash delivery is simulated: the route must still accept a signed request.
vi.mock("@upstash/qstash", () => {
  const Receiver = vi.fn().mockImplementation(() => ({
    verify: vi.fn().mockResolvedValue(true),
  }));
  return { Receiver };
});

import { db, rawDb } from "../src/lib/db";
import { env } from "../src/lib/env";
import { enqueueJob, recordWorkerHeartbeat, workerLiveness } from "../src/lib/workflow/jobs";
import {
  drainScheduledWork,
  newScheduledInvocationId,
  SCHEDULED_WORKER_ID,
} from "../src/lib/workflow/scheduled";
import { ensureRecurringJobs } from "../src/lib/workflow/recurring";
import { acceptScheduledRun } from "../src/lib/workflow/schedule-endpoint";
import { JOB_TYPES } from "../src/lib/constants";
import { RETIRED_PROCUREMENT_REASON } from "../src/lib/procurement/retiredWorkflow";
import { runWithTenant } from "../src/lib/tenant";
import * as progress from "../src/lib/workflow/progress";

const noRecurring = async () => undefined;

function request(options: { method?: string; authorization?: string; signature?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.authorization) headers.authorization = options.authorization;
  if (options.signature) headers["upstash-signature"] = options.signature;
  const method = options.method ?? "POST";
  return new Request("http://localhost:3000/api/cron/process-jobs", {
    method,
    headers,
    ...(method === "GET" ? {} : { body: JSON.stringify({ trigger: "cron-job.org" }) }),
  });
}

async function enqueuePurge(count: number) {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const job = await enqueueJob({
      type: JOB_TYPES.PURGE_EXPIRED,
      payload: {},
      idempotencyKey: `test-purge-${randomUUID()}`,
      maxAttempts: 2,
    });
    ids.push(job.id);
  }
  return ids;
}

beforeEach(async () => {
  // Unattended suites create jobs under their own organizations; a tenant-scoped
  // delete would leave them behind and let the bounded drain claim them. Clean
  // the whole queue and heartbeat table so every scheduled test starts empty.
  await rawDb.backgroundJob.deleteMany();
  await rawDb.workerHeartbeat.deleteMany();
});

afterEach(async () => {
  await rawDb.backgroundJob.deleteMany();
  await rawDb.workerHeartbeat.deleteMany();
  env.CRON_SECRET = "";
});

afterAll(async () => {
  await db.$disconnect();
});

describe("scheduled cron route", () => {
  it("accepts a valid bearer secret and acknowledges without doing the work inline", async () => {
    env.CRON_SECRET = "staging-cron-secret-value";
    const scheduled: Array<() => void | Promise<void>> = [];
    const response = await acceptScheduledRun(request({ authorization: "Bearer staging-cron-secret-value" }), {
      schedule: (task) => scheduled.push(task),
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.accepted).toBe(true);
    expect(body.source).toBe("bearer");
    // A 202 is an acknowledgement. It must not report completed work.
    expect(body.processed).toBeUndefined();
    expect(body.completed).toBeUndefined();
    expect(body).not.toHaveProperty("jobs");
    expect(scheduled).toHaveLength(1);
  });

  it("rejects an invalid bearer secret and schedules nothing", async () => {
    env.CRON_SECRET = "staging-cron-secret-value";
    const scheduled: Array<() => void | Promise<void>> = [];
    const response = await acceptScheduledRun(request({ authorization: "Bearer wrong-secret" }), {
      schedule: (task) => scheduled.push(task),
    });
    expect(response.status).toBe(401);
    expect(scheduled).toHaveLength(0);
  });

  it("rejects a missing secret and schedules nothing", async () => {
    env.CRON_SECRET = "staging-cron-secret-value";
    const scheduled: Array<() => void | Promise<void>> = [];
    const response = await acceptScheduledRun(request(), { schedule: (task) => scheduled.push(task) });
    expect(response.status).toBe(401);
    expect(scheduled).toHaveLength(0);
  });

  it("still accepts a QStash-signed request", async () => {
    env.CRON_SECRET = "";
    const scheduled: Array<() => void | Promise<void>> = [];
    const response = await acceptScheduledRun(
      request({ signature: "valid.sig.here", authorization: "" }),
      { schedule: (task) => scheduled.push(task) },
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.source).toBe("qstash");
    expect(scheduled).toHaveLength(1);
  });

  it("registers exactly one background callback per accepted request", async () => {
    env.CRON_SECRET = "staging-cron-secret-value";
    const scheduled: Array<() => void | Promise<void>> = [];
    await acceptScheduledRun(request({ method: "GET", authorization: "Bearer staging-cron-secret-value" }), {
      schedule: (task) => scheduled.push(task),
    });
    expect(scheduled).toHaveLength(1);
  });

  it("gives every invocation a distinct worker identity", () => {
    const first = newScheduledInvocationId();
    const second = newScheduledInvocationId();
    expect(first).toMatch(/^scheduled-[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
    expect(SCHEDULED_WORKER_ID).not.toBe(first);
  });
});

describe("bounded scheduled drain", () => {
  it("does not plan recurring work or claim other tenants and job types during a Preview drain", async () => {
    const [otherType] = await enqueuePurge(1);
    const enqueue = () => enqueueJob({
      type: JOB_TYPES.CHECK_INVENTORY,
      payload: {},
      idempotencyKey: `preview-${randomUUID()}`,
    });
    const own = await enqueue();
    const otherTenant = await runWithTenant({ organizationId: "org_ogs", source: "internal" }, enqueue);
    const recurring = vi.fn(noRecurring);
    const result = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      scope: { organizationId: "org_mfbmt", types: [JOB_TYPES.CHECK_INVENTORY] },
      recurring,
    });

    expect(result.claimed).toBe(1);
    // A retired inventory driver is visibly parked, not executed or disguised as a
    // success. Preview still cannot claim a foreign tenant or another job type.
    expect(result.deadLettered).toBe(0);
    expect(result.completed).toBe(0);
    expect(result.parked).toBe(1);
    expect(recurring).not.toHaveBeenCalled();
    expect(await db.backgroundJob.findUnique({ where: { id: own.id } })).toMatchObject({
      attempts: 1, status: "PARKED", progress: RETIRED_PROCUREMENT_REASON, lastError: null,
    });
    expect(await db.backgroundJob.findUnique({ where: { id: otherType } })).toMatchObject({ attempts: 0 });
    const untouched = await runWithTenant({ organizationId: "org_ogs", source: "internal" }, () =>
      db.backgroundJob.findUnique({ where: { id: otherTenant.id } }),
    );
    expect(untouched).toMatchObject({ attempts: 0 });
  });

  it("processes due jobs and stops at the shared job cap", async () => {
    const ids = await enqueuePurge(5);
    const invocationId = newScheduledInvocationId();

    const first = await drainScheduledWork({
      invocationId,
      maxJobs: 3,
      recurring: noRecurring,
    });
    expect(first.claimed).toBe(3);
    expect(first.completed).toBe(3);
    expect(first.budgetReached).toBe(false);
    expect(first.recurringPlanned).toBe(true);
    expect(first.error).toBeNull();

    const completed = await db.backgroundJob.count({ where: { id: { in: ids }, status: "COMPLETED" } });
    expect(completed).toBe(3);

    const second = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      maxJobs: 3,
      recurring: noRecurring,
    });
    expect(second.claimed).toBe(2);
    expect(await db.backgroundJob.count({ where: { status: "COMPLETED" } })).toBe(5);
  });

  it("exits cleanly on an empty queue", async () => {
    const stats = await drainScheduledWork({ invocationId: newScheduledInvocationId(), recurring: noRecurring });
    expect(stats.claimed).toBe(0);
    expect(stats.completed).toBe(0);
    expect(stats.budgetReached).toBe(false);
    expect(stats.error).toBeNull();
  });

  it("stops between jobs when the time budget is exhausted", async () => {
    await enqueuePurge(4);
    // startedAt, plan, first job check, post-job check…
    const times = [0, 0, 0, 5_000, 5_000, 5_000];
    let index = 0;
    const now = () => times[Math.min(index++, times.length - 1)];

    const stats = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      budgetMs: 1_000,
      maxJobs: 10,
      concurrency: 1,
      now,
      recurring: noRecurring,
    });

    expect(stats.claimed).toBe(1);
    expect(stats.budgetReached).toBe(true);
    expect(await db.backgroundJob.count({ where: { status: "COMPLETED" } })).toBe(1);
    expect(await db.backgroundJob.count({ where: { status: "QUEUED" } })).toBe(3);
  });

  it("records retries and dead-letters only after the job's own attempt limit", async () => {
    const job = await enqueueJob({
      type: JOB_TYPES.PURGE_EXPIRED,
      payload: {},
      idempotencyKey: `test-throwing-${randomUUID()}`,
      maxAttempts: 2,
    });

    const temporaryFailure = vi.spyOn(progress, "purgeProgressEvents").mockRejectedValue(new Error("temporary 503"));
    try {
      const first = await drainScheduledWork({
        invocationId: newScheduledInvocationId(),
        maxJobs: 1,
        recurring: noRecurring,
      });
      expect(first.claimed).toBe(1);
      expect(first.retried).toBe(1);
      expect(first.deadLettered).toBe(0);

      const queued = await db.backgroundJob.findUnique({ where: { id: job.id } });
      expect(queued?.status).toBe("QUEUED");
      expect(queued?.lastError).toContain("temporary service or connection issue");

      await db.backgroundJob.update({ where: { id: job.id }, data: { runAfter: new Date(Date.now() - 1_000) } });
      const second = await drainScheduledWork({
        invocationId: newScheduledInvocationId(),
        maxJobs: 1,
        recurring: noRecurring,
      });
      expect(second.deadLettered).toBe(1);

      const failed = await db.backgroundJob.findUnique({ where: { id: job.id } });
      expect(failed?.status).toBe("FAILED");
      expect(failed?.deadLetteredAt).not.toBeNull();
    } finally {
      temporaryFailure.mockRestore();
    }
  });

  it("stops an extraction job with missing required input without retrying", async () => {
    const job = await enqueueJob({
      type: JOB_TYPES.EXTRACT_ENQUIRY,
      payload: {},
      idempotencyKey: randomUUID(),
      maxAttempts: 3,
    });
    const result = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      maxJobs: 1,
      recurring: noRecurring,
    });
    expect(result.claimed).toBe(1);
    expect(result.retried).toBe(0);
    expect(result.deadLettered).toBe(1);
    const failed = await db.backgroundJob.findUnique({ where: { id: job.id } });
    expect(failed).toMatchObject({ status: "FAILED", attempts: 1, lastError: expect.stringContaining("needs valid input") });
  });

  it("recovers an expired lease but never marks an interrupted job completed", async () => {
    // attempts === maxAttempts: the old owner's lease lapsed, so the sweep must
    // dead-letter it instead of pretending it finished.
    const interrupted = await enqueueJob({
      type: JOB_TYPES.EXTRACT_ENQUIRY,
      payload: { enquiryId: randomUUID() },
      idempotencyKey: `test-interrupted-${randomUUID()}`,
      maxAttempts: 1,
    });
    await db.backgroundJob.update({
      where: { id: interrupted.id },
      data: {
        status: "PROCESSING",
        attempts: 1,
        lockedBy: "worker-that-died",
        lockedAt: new Date(Date.now() - 120_000),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      },
    });

    const stats = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      recurring: noRecurring,
    });

    expect(stats.recovered).toBeGreaterThanOrEqual(1);
    const row = await db.backgroundJob.findUnique({ where: { id: interrupted.id } });
    expect(row?.status).toBe("FAILED");
    expect(row?.deadLetteredAt).not.toBeNull();
  });

  it("never lets two overlapping invocations process the same job", async () => {
    const ids = await enqueuePurge(4);
    const [a, b] = await Promise.all([
      drainScheduledWork({ invocationId: newScheduledInvocationId(), maxJobs: 4, recurring: noRecurring }),
      drainScheduledWork({ invocationId: newScheduledInvocationId(), maxJobs: 4, recurring: noRecurring }),
    ]);

    expect(a.claimed + b.claimed).toBe(4);
    const jobs = await db.backgroundJob.findMany({ where: { id: { in: ids } } });
    expect(jobs.every((job) => job.status === "COMPLETED")).toBe(true);
    // One claim each: a duplicate claim would have incremented attempts twice.
    expect(jobs.every((job) => job.attempts === 1)).toBe(true);
  });
});

describe("recurring planner", () => {
  it("is idempotent, so a five-minute scheduler creates no duplicate jobs", async () => {
    await db.backgroundJob.deleteMany();
    const now = Date.UTC(2026, 11, 1, 9, 2, 0);
    await ensureRecurringJobs(now);
    const afterFirst = await db.backgroundJob.findMany({ select: { type: true, idempotencyKey: true } });
    await ensureRecurringJobs(now);
    const afterSecond = await db.backgroundJob.findMany({ select: { type: true, idempotencyKey: true } });

    expect(afterSecond).toHaveLength(afterFirst.length);
    expect(new Set(afterSecond.map((job) => job.idempotencyKey)).size).toBe(afterSecond.length);
    expect(afterSecond.some((job) => job.type === JOB_TYPES.OPS_CHECK)).toBe(true);
    expect(afterSecond.some((job) => job.type === JOB_TYPES.PURGE_EXPIRED)).toBe(true);
  });

  it("is the single planner used by the continuous worker", () => {
    const workerSource = fs.readFileSync(path.join(process.cwd(), "src", "worker.ts"), "utf8");
    expect(workerSource).toContain('from "./lib/workflow/recurring"');
    expect(workerSource).not.toMatch(/async function ensureRecurringJobs/);
    expect(workerSource).not.toContain("JOB_TYPES.SYNC_EMAIL");
  });
});

describe("worker liveness by execution mode", () => {
  it("keeps a scheduled heartbeat healthy across a five-minute schedule", async () => {
    await recordWorkerHeartbeat(SCHEDULED_WORKER_ID, { mode: "scheduled", status: "idle" });
    await db.workerHeartbeat.update({
      where: { workerId: SCHEDULED_WORKER_ID },
      data: { lastSeenAt: new Date(Date.now() - 5 * 60_000) },
    });

    // Five minutes is stale for the continuous worker's 60s override…
    const status = await workerLiveness(60_000);
    expect(status.status).toBe("HEALTHY");
    expect(status.mode).toBe("scheduled");
    expect(status.staleAfterMs).toBe(env.SCHEDULED_WORKER_STALE_MS);
  });

  it("reports a scheduled heartbeat as stale when the scheduler stops", async () => {
    await recordWorkerHeartbeat(SCHEDULED_WORKER_ID, { mode: "scheduled", status: "idle" });
    await db.workerHeartbeat.update({
      where: { workerId: SCHEDULED_WORKER_ID },
      data: { lastSeenAt: new Date(Date.now() - env.SCHEDULED_WORKER_STALE_MS - 60_000) },
    });
    const status = await workerLiveness();
    expect(status.status).toBe("STALE");
    expect(status.mode).toBe("scheduled");
  });

  it("leaves continuous worker monitoring unchanged", async () => {
    await recordWorkerHeartbeat("worker-continuous", { mode: "continuous", status: "idle" });
    await db.workerHeartbeat.update({
      where: { workerId: "worker-continuous" },
      data: { lastSeenAt: new Date(Date.now() - 120_000) },
    });
    const status = await workerLiveness(60_000);
    expect(status.status).toBe("STALE");
    expect(status.mode).toBe("continuous");
    expect(status.staleAfterMs).toBe(60_000);
  });

  it("keeps one stable scheduled heartbeat row across invocations", async () => {
    await drainScheduledWork({ invocationId: "scheduled-first", recurring: noRecurring });
    await drainScheduledWork({ invocationId: "scheduled-second", recurring: noRecurring });

    const rows = await db.workerHeartbeat.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].workerId).toBe(SCHEDULED_WORKER_ID);
    const meta = JSON.parse(rows[0].metaJson) as { mode: string; lastRun: { invocationId: string } };
    expect(meta.mode).toBe("scheduled");
    expect(meta.lastRun.invocationId).toBe("scheduled-second");
  });
});
