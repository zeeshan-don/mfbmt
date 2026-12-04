import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { claimJob, enqueueJob, releaseExpiredJobs } from "../src/lib/workflow/jobs";

const ORG = "org_mfbmt";

async function enqueue(type: "EXTRACT_ENQUIRY" | "RUN_DEEP_RESEARCH", priority?: number) {
  return enqueueJob({
    type,
    payload: { enquiryId: randomUUID() },
    idempotencyKey: `fair-${randomUUID()}`,
    ...(priority === undefined ? {} : { priority }),
  });
}

beforeEach(async () => {
  await releaseExpiredJobs();
  await db.backgroundJob.deleteMany();
});

afterAll(async () => {
  await db.backgroundJob.deleteMany();
  await db.$disconnect();
});

describe("queue priority and fair share", () => {
  it("claims the highest-priority due job first", async () => {
    const low = await enqueue("EXTRACT_ENQUIRY");
    const high = await enqueue("EXTRACT_ENQUIRY", 500);
    const middle = await enqueue("EXTRACT_ENQUIRY");

    const first = await claimJob("worker-priority");
    expect(first?.id).toBe(high.id);
    const second = await claimJob("worker-priority");
    expect([low.id, middle.id]).toContain(second?.id);
  });

  it("defaults an interactive job above bulk research", async () => {
    await enqueue("RUN_DEEP_RESEARCH");
    const interactive = await enqueue("EXTRACT_ENQUIRY");

    const claimed = await claimJob("worker-defaults");
    expect(claimed?.id).toBe(interactive.id);
  });

  it("caps a single tenant at the configured worker share", async () => {
    const jobs = [];
    for (let index = 0; index < 14; index += 1) jobs.push(await enqueue("EXTRACT_ENQUIRY"));

    const claimed = [];
    for (let index = 0; index < 12; index += 1) {
      const job = await claimJob(`worker-share-${index}`);
      if (job) claimed.push(job.id);
    }
    expect(claimed).toHaveLength(12);

    // A due job remains, but this tenant already holds its full share. A new
    // claim must not overrun the worker: it returns null instead of piling on.
    const blocked = await claimJob("worker-share-blocked");
    expect(blocked).toBeNull();
    const queued = await db.backgroundJob.count({ where: { organizationId: ORG, status: "QUEUED" } });
    expect(queued).toBeGreaterThan(0);
    expect(jobs).toHaveLength(14);
  });

  it("keeps the intake lane free even when research is the only queued work", async () => {
    const research = await enqueue("RUN_DEEP_RESEARCH");
    expect(await claimJob("intake-lane", undefined, true)).toBeNull();
    const intake = await enqueue("EXTRACT_ENQUIRY");
    expect((await claimJob("intake-lane", undefined, true))?.id).toBe(intake.id);
    expect((await claimJob("research-lane"))?.id).toBe(research.id);
  });

  it("caps expensive research separately from routine work under simultaneous claims", async () => {
    for (let index = 0; index < 6; index += 1) await enqueue("RUN_DEEP_RESEARCH");

    const simultaneous = await Promise.all(Array.from({ length: 6 }, (_, index) => claimJob("worker-research-" + index)));
    const researchClaims = simultaneous.filter((job) => job?.type === "RUN_DEEP_RESEARCH");
    expect(researchClaims).toHaveLength(4);

    const blocked = await claimJob("worker-research-blocked");
    expect(blocked).toBeNull();
  });
});
